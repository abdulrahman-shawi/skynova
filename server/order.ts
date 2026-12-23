'use server'

import { decrypt } from "@/lib/auth";
import { calculateAffiliateCommissionAmount } from "@/lib/affiliate";
import { askOrderCancelReason } from "@/lib/ai-proactive";
import { prisma } from "@/lib/prisma"
import { cookies } from "next/headers";
import { createFatihShipment, createBabelExpressShipment } from "@/server/shipping";
import { FATIH_COMPANY_NAME } from "@/lib/fatih";
import { BABEL_EXPRESS_COMPANY_NAME } from "@/lib/babel-express";

const AFFILIATE_COOKIE_NAME = 'affiliate-code';

const SOLD_ORDER_STATUSES = new Set(["تم تسليم الطلب", "تم التسليم", "مدفوعة"]);
const PAID_COMMISSION_ORDER_STATUSES = new Set(["تم استلام الطلب", "تم تسليم الطلب", "تم التسليم", "مدفوعة", "تم البيع"]);
const STOCK_RETURN_STATUSES = new Set(["فشل التسليم مرتجع", "تم الغاء الطلب"]);
const REASON_STATUSES = new Set(["فشل التسليم مرتجع", "تم الغاء الطلب", "تم إلغاء الطلب", "معلق / نقص معلومات"]);
const DEFAULT_TURKEY_EXCHANGE_RATE = 44;

// جلب سعر صرف الدولار مقابل الليرة السورية من الإعدادات العامة (0 إذا لم يُضبط)
async function getSyriaExchangeRateFromSettings() {
    try {
        const settings = await prisma.generalSetting.findFirst({
            orderBy: { id: "asc" },
            select: { usdToSypRate: true },
        });
        const rate = Number(settings?.usdToSypRate || 0);
        return rate > 0 ? rate : 0;
    } catch (error) {
        return 0;
    }
}

const isSoldOrderStatus = (status: string) => SOLD_ORDER_STATUSES.has(status);
const shouldMarkAffiliateCommissionPaid = (status: string) => PAID_COMMISSION_ORDER_STATUSES.has(String(status || "").trim());
const isStockReturnStatus = (status: string) => STOCK_RETURN_STATUSES.has(status);
const isReasonStatus = (status: string) => REASON_STATUSES.has(status);
const WAREHOUSE_ROLE_NAME = "مستودع";

const normalizeWarehouseLocation = (location?: string | null) => {
    const value = String(location || "").trim().toLowerCase();
    if (!value) return "";

    if (value === "سوريا" || value === "syria") return "سوريا";
    if (value === "تركيا" || value === "turkey") return "تركيا";
    return String(location || "").trim();
};

const parseOptionalDate = (value: any) => {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return date;
};

const getOrderSortTimestamp = (orderLike: any) => {
    const dateValue = orderLike?.manualCreatedAt || orderLike?.createdAt;
    const parsed = new Date(dateValue);
    if (Number.isNaN(parsed.getTime())) return 0;
    return parsed.getTime();
};

const sortOrdersByDisplayDateDesc = <T extends { manualCreatedAt?: Date | null; createdAt?: Date | null }>(orders: T[]) => {
    return [...orders].sort((a, b) => getOrderSortTimestamp(b) - getOrderSortTimestamp(a));
};

async function applyOrderStockChange(
    tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
    order: { warehouseId?: number | null; warehouse?: { location?: string | null } | null; items: Array<{ productId: number; quantity: number }> },
    direction: "restore" | "reserve",
    userId?: string | null,
    reason?: string
) {
    const warehouseId = order.warehouseId ? Number(order.warehouseId) : null;
    const movementType = direction === "restore" ? "IN" : "OUT";
    const movementReason = reason || (direction === "restore" ? "إرجاع مخزون للطلب" : "حجز مخزون للطلب");

    for (const item of order.items) {
        const quantity = Number(item.quantity || 0);
        if (quantity <= 0) continue;

        let stock = null;
        if (warehouseId && !Number.isNaN(warehouseId)) {
            stock = await tx.productStock.findFirst({
                where: {
                    productId: item.productId,
                    warehouseId,
                },
            });
        }

        if (!stock && order.warehouse?.location) {
            const stockCountry = String(order.warehouse.location).trim();
            stock = await tx.productStock.findFirst({
                where: {
                    productId: item.productId,
                    warehouse: { location: stockCountry },
                },
                orderBy: { quantity: "desc" },
            });
        }

        if (direction === "restore") {
            if (stock) {
                await tx.productStock.update({
                    where: { id: stock.id },
                    data: { quantity: (Number(stock.quantity) || 0) + quantity },
                });
            } else if (warehouseId && !Number.isNaN(warehouseId)) {
                await tx.productStock.create({
                    data: {
                        productId: item.productId,
                        warehouseId,
                        quantity,
                    },
                });
            }

            if (stock || (warehouseId && !Number.isNaN(warehouseId))) {
                const movementWarehouseId = stock ? Number(stock.warehouseId) : warehouseId as number;
                await tx.stockMovement.create({
                    data: {
                        productId: item.productId,
                        warehouseId: movementWarehouseId,
                        quantity,
                        type: movementType,
                        reason: movementReason,
                        userId: userId || null,
                    },
                });
            }

            continue;
        }

        if (!stock) {
            throw new Error(`لا يمكن إعادة حجز المنتج ${item.productId} لأنه غير موجود في المخزن`);
        }

        const currentQuantity = Number(stock.quantity) || 0;
        if (currentQuantity < quantity) {
            throw new Error(`كمية المنتج ${item.productId} في المخزن غير كافية لإعادة الطلب إلى حالة نشطة`);
        }

        await tx.productStock.update({
            where: { id: stock.id },
            data: { quantity: currentQuantity - quantity },
        });

        await tx.stockMovement.create({
            data: {
                productId: item.productId,
                warehouseId: Number(stock.warehouseId),
                quantity,
                type: movementType,
                reason: movementReason,
                userId: userId || null,
            },
        });
    }
}

function isWarehouseRole(user: any) {
    const roleName = String(user?.permission?.roleName || "").trim();
    return roleName.includes(WAREHOUSE_ROLE_NAME);
}

function canViewOrders(user: any) {
    if (!user) return false;
    if (user.accountType === "ADMIN") return true;
    if (isWarehouseRole(user)) return true;
    return Boolean(user?.permission?.viewOrders);
}

function getAllowedWarehouseLocations(user: any) {
    const locations: string[] = [];

    if (user?.permission?.accessSyria === true) {
        locations.push("سوريا");
    }

    if (user?.permission?.accessTurkey === true) {
        locations.push("تركيا");
    }

    return locations;
}

function shouldRestrictOrdersByWarehouseLocation(user: any) {
    if (!user || user.accountType === "ADMIN") return false;
    return getAllowedWarehouseLocations(user).length > 0;
}

// المستودعات المسموح بها للدور (قائمة فارغة = كل المستودعات)
function getAllowedWarehouseIds(user: any): number[] {
    const warehouses = user?.permission?.allowedWarehouses;
    if (!Array.isArray(warehouses)) return [];
    return warehouses
        .map((warehouse: any) => Number(warehouse?.id))
        .filter((id: number) => !Number.isNaN(id));
}

function shouldRestrictOrdersByWarehouse(user: any) {
    if (!user || user.accountType === "ADMIN") return false;
    return getAllowedWarehouseIds(user).length > 0;
}

export async function getCurrentSessionUser() {
    try {
        const session = cookies().get("skynova")?.value;
        if (!session) return null;

        const decoded = await decrypt(session);
        if (!decoded?.userId) return null;

        return await prisma.user.findUnique({
            where: { id: String(decoded.userId) },
            include: { permission: { include: { allowedWarehouses: true } } },
        });
    } catch {
        return null;
    }
}

async function resolveAffiliateCodeFromServerAction(inputCode?: string | null) {
    const normalizedInputCode = String(inputCode || '').trim();
    if (normalizedInputCode) {
        return normalizedInputCode;
    }

    try {
        const cookieValue = cookies().get(AFFILIATE_COOKIE_NAME)?.value;
        return String(cookieValue || '').trim();
    } catch {
        return '';
    }
}

async function applyAffiliateAttribution(
    tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
    orderId: number,
    items: any[],
    affiliateCode?: string | null,
) {
    const resolvedCode = await resolveAffiliateCodeFromServerAction(affiliateCode);
    if (!resolvedCode) {
        return;
    }

    const affiliateLink = await tx.affiliateLink.findUnique({
        where: { uniqueCode: resolvedCode },
        include: {
            product: {
                select: {
                    id: true,
                    affiliatePrice: true,
                    affiliateCommissionRate: true,
                },
            },
        },
    });

    if (!affiliateLink) {
        return;
    }

    let conversionsToAdd = 0;

    for (const rawItem of items) {
        const productId = Number(rawItem?.productId || 0);
        if (productId !== affiliateLink.productId) {
            continue;
        }

        const quantity = Number(rawItem?.quantity || 0);
        if (quantity <= 0) {
            continue;
        }

        const orderItem = await tx.orderItem.findFirst({
            where: {
                orderId,
                productId,
                affiliateLinkId: null,
            },
            orderBy: { id: 'asc' },
        });

        if (!orderItem) {
            continue;
        }

        const orderPrice = Number(rawItem?.price || 0);
        const commissionAmount = calculateAffiliateCommissionAmount({
            affiliatePrice: affiliateLink.product?.affiliatePrice,
            orderPrice,
            quantity,
            productRate: affiliateLink.product?.affiliateCommissionRate,
            linkRate: affiliateLink.commissionRate,
        });

        await tx.orderItem.update({
            where: { id: orderItem.id },
            data: {
                affiliateLinkId: affiliateLink.id,
            },
        });

        await tx.commission.create({
            data: {
                affiliateLinkId: affiliateLink.id,
                orderId,
                amount: commissionAmount,
                status: 'PENDING',
            },
        });

        conversionsToAdd += 1;
    }

    if (conversionsToAdd > 0) {
        await tx.affiliateLink.update({
            where: { id: affiliateLink.id },
            data: {
                conversions: {
                    increment: conversionsToAdd,
                },
            },
        });
    }
}

function canManageOrderShipping(user: any) {
    if (!user) return false;
    if (user.accountType === "ADMIN") return true;
    return isWarehouseRole(user);
}

/**
 * ترجع قائمة معرفات المستخدمين ضمن نطاق المستخدم الحالي:
 * نفسه + الموظفون المرتبطون به مباشرة عبر parentId.
 */
async function getScopedUserIds(userId: string) {
    const rows = await prisma.user.findMany({
        where: {
            OR: [
                { id: userId },
                { parentId: userId },
            ],
        },
        select: { id: true },
    });

    return rows.map((row) => row.id);
}

const orderItemSelect = {
    id: true,
    quantity: true,
    price: true,
    discount: true,
    productId: true,
    product: {
        select: {
            id: true,
            name: true,
        },
    },
} as const;

const orderBaseSelect = {
    id: true,
    orderNumber: true,
    usdToTryRateAtOrder: true,
    usdToSypRateAtOrder: true,
    totalAmount: true,
    discount: true,
    finalAmount: true,
    paymentMethod: true,
    receiverName: true,
    receiverPhone: true,
    country: true,
    city: true,
    municipality: true,
    fullAddress: true,
    deliveryNotes: true,
    googleMapsLink: true,
    amount: true,
    amountBank: true,
    deliveryMethod: true,
    additionalNotes: true,
    cancelReason: true,
    status: true,
    userId: true,
    customerId: true,
    shippingId: true,
    shippingPrice: true,
    moneyTransferCommission: true,
    otherCommissions: true,
    fatihOrderId: true,
    fatihQrCode: true,
    fatihCode: true,
    fatihCitySourceId: true,
    fatihCityTargetId: true,
    fatihUnitId: true,
    fatihWeightId: true,
    fatihSizeId: true,
    babelAwb: true,
    createdAt: true,
    manualCreatedAt: true,
    updatedAt: true,
    warehouse: {
        select: {
            id: true,
            name: true,
            location: true,
        },
    },
    shipping: {
        select: {
            id: true,
            name: true,
            price: true,
        },
    },
    user: {
        select: {
            id: true,
            username: true,
            phone: true,
        },
    },
    customer: {
        select: {
            id: true,
            name: true,
            phone: true,
            countryCode: true,
        },
    },
} as const;

const orderListSelect = {
    ...orderBaseSelect,
} as const;

const orderDetailsSelect = {
    ...orderBaseSelect,
    items: {
        select: orderItemSelect,
    },
} as const;

export async function getOrders() {
    const currentUser = await getCurrentSessionUser();
    if (!currentUser) {
        return { success: false, error: "غير مصرح لك بعرض الطلبات" };
    }

    if (!canViewOrders(currentUser)) {
        return { success: false, error: "غير مصرح لك بعرض الطلبات" };
    }

    const isAdminUser = currentUser.accountType === "ADMIN";
    const allowedWarehouseLocations = getAllowedWarehouseLocations(currentUser);
    const shouldRestrictByLocation = shouldRestrictOrdersByWarehouseLocation(currentUser);
    const allowedWarehouseIds = getAllowedWarehouseIds(currentUser);
    const shouldRestrictByWarehouse = shouldRestrictOrdersByWarehouse(currentUser);

    const where: any = {};

    if (!isAdminUser) {
        if (shouldRestrictByLocation) {
            if (allowedWarehouseLocations.length === 0) {
                return { success: true, data: [] };
            }

            where.warehouse = {
                location: {
                    in: allowedWarehouseLocations,
                },
            };
        }

        if (shouldRestrictByWarehouse) {
            where.warehouseId = {
                in: allowedWarehouseIds,
            };
        }

        if (!isWarehouseRole(currentUser)) {
            const scopedUserIds = await getScopedUserIds(currentUser.id);
            where.userId = {
                in: scopedUserIds.length > 0 ? scopedUserIds : [currentUser.id],
            };
        }
    }

    const order = await prisma.order.findMany({
        where,
        orderBy:{createdAt:"desc"},
        select: orderListSelect,
    })

    return {success:true , data:sortOrdersByDisplayDateDesc(order)}
}

export async function getOrdersByUser(userId: any) {
    const orders = await prisma.order.findMany({
        where: {
            // هنا يكمن السر: تصفية النتائج حسب معرف المستخدم
            customerId: userId 
        },
        orderBy: { createdAt: "desc" },
        select: orderDetailsSelect,
    })
    return { success: true, data: sortOrdersByDisplayDateDesc(orders) }
}

export async function getOrderById(orderId: string | number) {
    const currentUser = await getCurrentSessionUser();
    if (!currentUser) {
        return { success: false, error: "غير مصرح لك بعرض الطلبات" };
    }

    if (!canViewOrders(currentUser)) {
        return { success: false, error: "غير مصرح لك بعرض الطلبات" };
    }

    const normalizedOrderId = Number(orderId);
    if (Number.isNaN(normalizedOrderId)) {
        return { success: false, error: "معرف الطلب غير صالح" };
    }

    const order = await prisma.order.findUnique({
        where: { id: normalizedOrderId },
        select: orderDetailsSelect,
    });

    if (!order) {
        return { success: false, error: "الطلب غير موجود" };
    }

    const isAdminUser = currentUser.accountType === "ADMIN";
    const isWarehouseUser = isWarehouseRole(currentUser);
    const shouldRestrictByLocation = shouldRestrictOrdersByWarehouseLocation(currentUser);

    if (!isAdminUser) {
        if (shouldRestrictByLocation) {
            const allowedWarehouseLocations = getAllowedWarehouseLocations(currentUser);
            const orderWarehouseLocation = normalizeWarehouseLocation(order?.warehouse?.location);
            const canAccessWarehouse = allowedWarehouseLocations
                .map((location) => normalizeWarehouseLocation(location))
                .includes(orderWarehouseLocation);

            if (!canAccessWarehouse) {
                return { success: false, error: "غير مصرح لك بعرض هذا الطلب" };
            }
        }

        if (shouldRestrictOrdersByWarehouse(currentUser)) {
            const allowedWarehouseIds = getAllowedWarehouseIds(currentUser);
            if (!allowedWarehouseIds.includes(Number(order.warehouse?.id))) {
                return { success: false, error: "غير مصرح لك بعرض هذا الطلب" };
            }
        }

        if (!isWarehouseUser) {
            const scopedUserIds = await getScopedUserIds(currentUser.id);
            const allowedUserIds = scopedUserIds.length > 0 ? scopedUserIds : [currentUser.id];
            if (!allowedUserIds.includes(String(order.userId))) {
                return { success: false, error: "غير مصرح لك بعرض هذا الطلب" };
            }
        }
    }

    return { success: true, data: order };
}

export async function getOrdersByIds(orderIds: Array<string | number>) {
    const currentUser = await getCurrentSessionUser();
    if (!currentUser) {
        return { success: false, error: "غير مصرح لك بعرض الطلبات" };
    }

    if (!canViewOrders(currentUser)) {
        return { success: false, error: "غير مصرح لك بعرض الطلبات" };
    }

    const normalizedIds = Array.from(
        new Set(
            orderIds
                .map((orderId) => Number(orderId))
                .filter((orderId) => !Number.isNaN(orderId))
        )
    );

    if (normalizedIds.length === 0) {
        return { success: true, data: [] };
    }

    const isAdminUser = currentUser.accountType === "ADMIN";
    const allowedWarehouseLocations = getAllowedWarehouseLocations(currentUser);
    const shouldRestrictByLocation = shouldRestrictOrdersByWarehouseLocation(currentUser);

    const where: any = {
        id: {
            in: normalizedIds,
        },
    };

    if (!isAdminUser) {
        if (shouldRestrictByLocation) {
            if (allowedWarehouseLocations.length === 0) {
                return { success: true, data: [] };
            }

            where.warehouse = {
                location: {
                    in: allowedWarehouseLocations,
                },
            };
        }

        if (shouldRestrictOrdersByWarehouse(currentUser)) {
            where.warehouseId = {
                in: getAllowedWarehouseIds(currentUser),
            };
        }

        if (!isWarehouseRole(currentUser)) {
            const scopedUserIds = await getScopedUserIds(currentUser.id);
            where.userId = {
                in: scopedUserIds.length > 0 ? scopedUserIds : [currentUser.id],
            };
        }
    }

    const orders = await prisma.order.findMany({
        where,
        orderBy: { createdAt: "desc" },
        select: orderDetailsSelect,
    });

    return { success: true, data: sortOrdersByDisplayDateDesc(orders) };
}

export async function createOrder(data: any, items: any[], user: any) {
    try {
        const orderNumber = `ORD-${Date.now()}`;
        const manualCreatedAt = parseOptionalDate(data?.manualCreatedAt);
        const affiliateCode = await resolveAffiliateCodeFromServerAction(data?.affiliateCode);

        // استخدام Transaction لضمان سلامة البيانات
        const result = await prisma.$transaction(async (tx) => {
            const existingOrdersCount = await tx.order.count({
                where: { customerId: data.customerId }
            });

            const inputWarehouseId = Number(data.warehouseId || 0);
            const orderWarehouse = inputWarehouseId > 0
                ? await tx.warehouse.findUnique({ where: { id: inputWarehouseId }, select: { id: true, location: true } })
                : null;

            const stockCountry = String(data.stockCountry || orderWarehouse?.location || "").trim();

            if (!orderWarehouse && !stockCountry) {
                throw new Error("يرجى اختيار مستودع أو بلد المخزون");
            }

            const fallbackWarehouse = orderWarehouse || (stockCountry
                ? await tx.warehouse.findFirst({
                    where: { location: stockCountry },
                    orderBy: { id: "asc" },
                    select: { id: true, location: true }
                })
                : null);

            if (!fallbackWarehouse) {
                throw new Error("لم يتم العثور على مستودع مطابق");
            }

            const inputExchangeRate = Number(data.usdToTryRateAtOrder || 0);
            const usdToTryRateAtOrder = fallbackWarehouse.location === "تركيا"
                ? (inputExchangeRate > 0 ? inputExchangeRate : DEFAULT_TURKEY_EXCHANGE_RATE)
                : null;
            const inputSypRate = Number(data.usdToSypRateAtOrder || 0);
            const usdToSypRateAtOrder = fallbackWarehouse.location === "سوريا"
                ? (inputSypRate > 0 ? inputSypRate : await getSyriaExchangeRateFromSettings())
                : null;
            const shippingId = Number(data.shippingId || 0);
            const selectedShipping = shippingId > 0
                ? await tx.shipping.findUnique({ where: { id: shippingId }, select: { price: true } })
                : null;
            
            // 1. إنشاء الطلب
            const newOrder = await tx.order.create({
                data: {
                    orderNumber,
                    usdToTryRateAtOrder,
                    usdToSypRateAtOrder,
                    totalAmount: data.grandTotal + data.overallDiscount,
                    discount: data.overallDiscount,
                    finalAmount: data.grandTotal,
                    status: data.status,
                    paymentMethod: data.paymentMethod || "عند الاستلام",
                    receiverName: data.receiverName,
                    // ضمان أن receiverPhone مصفوفة حتى لو جاءت قيمة واحدة أو فارغة
                    receiverPhone: Array.isArray(data.receiverPhone) 
                        ? data.receiverPhone 
                        : data.receiverPhone ? [data.receiverPhone] : [],
                    country: data.country,
                    city: data.city,
                    municipality: data.municipality,
                    fullAddress: data.fullAddress,
                    googleMapsLink: data.googleMapsLink,
                    manualCreatedAt,
                    amount: data.amount,
                    amountBank: String(data.amountBank),
                    deliveryMethod: data.deliveryMethod,
                    deliveryNotes: data.deliveryNotes,
                    customer: { connect: { id: data.customerId } },
                    user: { connect: { id: user } },
                    shippingPrice: selectedShipping ? Number(selectedShipping.price || 0) : null,
                    ...(shippingId > 0 ? { shipping: { connect: { id: shippingId } } } : {}),
                    warehouse: { connect: { id: fallbackWarehouse.id } },
                    items: {
                        create: items.map((item: any) => ({
                            productId: parseInt(item.productId),
                            quantity: parseInt(item.quantity),
                            price: parseFloat(item.price),
                            discount: parseFloat(item.discount || 0),
                        }))
                    }
                }
            });

            // 2. تحديث المخزون داخل نفس العملية
            for (const item of items) {
                const productId = parseInt(item.productId);
                let remaining = parseInt(item.quantity);

                const stock = await tx.productStock.findUnique({
                    where: {
                        productId_warehouseId: {
                            productId,
                            warehouseId: fallbackWarehouse.id,
                        }
                    }
                });

                if (!stock) {
                    throw new Error(`المنتج رقم ${productId} غير موجود في المستودع المختار`);
                }

                const currentQty = Number(stock.quantity) || 0;
                if (currentQty < remaining) {
                    throw new Error(`الكمية المطلوبة للمنتج رقم ${productId} غير متوفرة في المستودع المختار`);
                }

                await tx.productStock.update({
                    where: { id: stock.id },
                    data: { quantity: currentQty - remaining }
                });

                await tx.stockMovement.create({
                    data: {
                        productId,
                        warehouseId: fallbackWarehouse.id,
                        quantity: remaining,
                        type: "OUT",
                        reason: `بيع - طلب رقم ${orderNumber}`,
                        userId: user ? String(user) : null,
                    },
                });
            }

            await tx.customer.update({
                where: { id: data.customerId },
                data: { status: "تم البيع" }
            });

            await tx.orderStatusLog.create({
                data: {
                    orderId: newOrder.id,
                    oldStatus: null,
                    newStatus: data.status,
                    userId: user ? String(user) : null,
                },
            });

            await applyAffiliateAttribution(tx, newOrder.id, items, affiliateCode);

            return newOrder;
        });

        return { success: true, order: result };
    } catch (error: any) {
        console.error("Error creating order:", error);
        return { success: false, error: error.message };
    }
}

export async function updateOrder(data: any, id: any, items: any) {
    try {
        const currentUser = await getCurrentSessionUser();

        // 1. جلب البيانات الأساسية خارج الـ Transaction لتقليل وقت القفل
        const oldOrder = await prisma.order.findUnique({
            where: { id },
            include: { items: true, warehouse: true }
        });

        if (!oldOrder) return { success: false, error: "الطلب غير موجود" };

        const nextUserId = currentUser?.accountType === "ADMIN"
            ? (data.userId || oldOrder.userId || currentUser?.id)
            : (oldOrder.userId || currentUser?.id);

        return await prisma.$transaction(async (tx) => {
            const inputWarehouseId = Number(data.warehouseId || oldOrder.warehouseId || 0);
            const orderWarehouse = inputWarehouseId > 0
                ? await tx.warehouse.findUnique({ where: { id: inputWarehouseId }, select: { id: true, location: true } })
                : null;

            const stockCountry = String(data.stockCountry || orderWarehouse?.location || oldOrder.warehouse?.location || "").trim();
            const oldOrderSavedRate = Number((oldOrder as any)?.usdToTryRateAtOrder || 0);
            const inputExchangeRate = Number(data.usdToTryRateAtOrder || 0);
            const usdToTryRateAtOrder = orderWarehouse?.location === "تركيا" || (!orderWarehouse && stockCountry === "تركيا")
                ? (inputExchangeRate > 0
                    ? inputExchangeRate
                    : (oldOrderSavedRate > 0
                        ? oldOrderSavedRate
                        : DEFAULT_TURKEY_EXCHANGE_RATE))
                : null;
            const oldOrderSavedSypRate = Number((oldOrder as any)?.usdToSypRateAtOrder || 0);
            const inputSypRate = Number(data.usdToSypRateAtOrder || 0);
            const usdToSypRateAtOrder = orderWarehouse?.location === "سوريا" || (!orderWarehouse && stockCountry === "سوريا")
                ? (inputSypRate > 0
                    ? inputSypRate
                    : (oldOrderSavedSypRate > 0
                        ? oldOrderSavedSypRate
                        : await getSyriaExchangeRateFromSettings()))
                : null;
            const shippingId = Number(data.shippingId || 0);
            const selectedShipping = shippingId > 0
                ? await tx.shipping.findUnique({ where: { id: shippingId }, select: { price: true } })
                : null;
            const manualCreatedAt = parseOptionalDate(data?.manualCreatedAt);

            const fallbackWarehouse = orderWarehouse || (stockCountry
                ? await tx.warehouse.findFirst({
                    where: { location: stockCountry },
                    orderBy: { id: "asc" },
                    select: { id: true, location: true }
                })
                : null);

            if (!fallbackWarehouse) {
                throw new Error("لم يتم العثور على مستودع مطابق");
            }

            if (fallbackWarehouse) {
                for (const oldItem of oldOrder.items) {
                    const stock = await tx.productStock.findUnique({
                        where: {
                            productId_warehouseId: {
                                productId: oldItem.productId,
                                warehouseId: Number(oldOrder.warehouseId),
                            }
                        }
                    });

                    if (stock) {
                        await tx.productStock.update({
                            where: { id: stock.id },
                            data: { quantity: (Number(stock.quantity) || 0) + oldItem.quantity }
                        });

                        await tx.stockMovement.create({
                            data: {
                                productId: oldItem.productId,
                                warehouseId: Number(oldOrder.warehouseId),
                                quantity: oldItem.quantity,
                                type: "IN",
                                reason: `تعديل طلب - إرجاع مخزون (${oldOrder.orderNumber})`,
                                userId: currentUser?.id || null,
                            },
                        });
                    }
                }
            }

            // ب - تحديث بيانات الطلب الرئيسية والعناصر (حذف وإضافة)
            const updatedOrder = await tx.order.update({
                where: { id },
                data: {
                    usdToTryRateAtOrder,
                    usdToSypRateAtOrder,
                    totalAmount: data.grandTotal + data.overallDiscount,
                    discount: data.overallDiscount,
                    finalAmount: data.grandTotal,
                    status: data.status,
                    paymentMethod: data.paymentMethod || "عند الاستلام",
                    receiverName: data.receiverName,
                    receiverPhone: data.receiverPhone,
                    country: data.country,
                    city: data.city,
                    municipality: data.municipality,
                    fullAddress: data.fullAddress,
                    googleMapsLink: data.googleMapsLink,
                    amountBank: String(data.amountBank),
                    amount: data.amount,
                    deliveryMethod: data.deliveryMethod,
                    deliveryNotes: data.deliveryNotes,
                    customer: { connect: { id: data.customerId } },
                    user: nextUserId ? { connect: { id: nextUserId } } : undefined,
                    shippingPrice: selectedShipping ? Number(selectedShipping.price || 0) : null,
                    manualCreatedAt,
                    shipping: shippingId > 0
                        ? { connect: { id: shippingId } }
                        : { disconnect: true },
                    warehouse: { connect: { id: fallbackWarehouse.id } },
                    items: {
                        deleteMany: {}, // حذف العناصر السابقة
                        create: items.map((item: any) => ({
                            productId: parseInt(item.productId),
                            quantity: parseInt(item.quantity),
                            price: parseFloat(item.price),
                            discount: parseFloat(item.discount || 0),
                        }))
                    }
                }
            });

            if (isSoldOrderStatus(data.status)) {
                await tx.customer.update({
                    where: { id: data.customerId },
                    data: { status: "تم البيع" }
                });
            }

            // ج - خصم المخزون الجديد
            if (fallbackWarehouse) {
                for (const newItem of items) {
                    const productId = parseInt(newItem.productId);
                    const remaining = parseInt(newItem.quantity);

                    const stock = await tx.productStock.findUnique({
                        where: {
                            productId_warehouseId: {
                                productId,
                                warehouseId: fallbackWarehouse.id,
                            }
                        }
                    });

                    if (!stock) {
                        throw new Error(`المنتج رقم ${productId} غير موجود في المستودع المختار`);
                    }

                    const currentQty = Number(stock.quantity) || 0;
                    if (currentQty < remaining) {
                        throw new Error(`الكمية المطلوبة للمنتج رقم ${productId} غير متوفرة في المستودع المختار`);
                    }

                    await tx.productStock.update({
                        where: { id: stock.id },
                        data: { quantity: currentQty - remaining }
                    });

                    await tx.stockMovement.create({
                        data: {
                            productId,
                            warehouseId: fallbackWarehouse.id,
                            quantity: remaining,
                            type: "OUT",
                            reason: `تعديل طلب - خصم مخزون (${oldOrder.orderNumber})`,
                            userId: currentUser?.id || null,
                        },
                    });
                }
            }

            if (String(oldOrder.status || "") !== String(data.status || "")) {
                await tx.orderStatusLog.create({
                    data: {
                        orderId: id,
                        oldStatus: oldOrder.status,
                        newStatus: data.status,
                        userId: currentUser?.id || null,
                    },
                });
            }

            return { success: true, data: updatedOrder };
        }, {
            maxWait: 5000, // الوقت الأقصى لانتظار بريزما للحصول على اتصال
            timeout: 20000 // وقت تنفيذ العملية بالكامل (20 ثانية)
        });

    } catch (error: any) {
        console.error("Critical Update Error:", error);
        return { success: false, error: "حدث خطأ في قاعدة البيانات، يرجى المحاولة مرة أخرى" };
    }
}

export async function deleteOrder(id: any) {
    try {
        const currentUser = await getCurrentSessionUser();

        // 1. جلب البيانات خارج الـ Transaction لتقليل وقت القفل
        const oldOrder = await prisma.order.findUnique({
            where: { id },
            include: { items: true, warehouse: true }
        });

        if (!oldOrder) return { success: false, error: "الطلب غير موجود" };

        return await prisma.$transaction(async (tx) => {
            const warehouseId = oldOrder.warehouseId ? Number(oldOrder.warehouseId) : null;

            if (warehouseId && !Number.isNaN(warehouseId)) {
                for (const item of oldOrder.items) {
                    const stock = await tx.productStock.findUnique({
                        where: {
                            productId_warehouseId: {
                                productId: item.productId,
                                warehouseId,
                            }
                        }
                    });

                    if (stock) {
                        await tx.productStock.update({
                            where: { id: stock.id },
                            data: { quantity: (Number(stock.quantity) || 0) + item.quantity }
                        });

                        await tx.stockMovement.create({
                            data: {
                                productId: item.productId,
                                warehouseId,
                                quantity: item.quantity,
                                type: "IN",
                                reason: `حذف طلب - إرجاع مخزون (${oldOrder.orderNumber})`,
                                userId: currentUser?.id || null,
                            },
                        });
                    }
                }
            } else {
                const stockCountry = String(oldOrder.warehouse?.location || "").trim();

                if (stockCountry) {
                    for (const item of oldOrder.items) {
                        const stock = await tx.productStock.findFirst({
                            where: {
                                productId: item.productId,
                                warehouse: { location: stockCountry }
                            },
                            orderBy: { quantity: "desc" }
                        });

                        if (stock) {
                            await tx.productStock.update({
                                where: { id: stock.id },
                                data: { quantity: (Number(stock.quantity) || 0) + item.quantity }
                            });

                            await tx.stockMovement.create({
                                data: {
                                    productId: item.productId,
                                    warehouseId: stock.warehouseId,
                                    quantity: item.quantity,
                                    type: "IN",
                                    reason: `حذف طلب - إرجاع مخزون (${oldOrder.orderNumber})`,
                                    userId: currentUser?.id || null,
                                },
                            });
                        }
                    }
                }
            }

            // ب - حذف الطلب
            // ملاحظة: سيحذف العناصر المرتبطة تلقائياً إذا كان الـ Schema يدعم Cascade Delete
            await tx.order.delete({
                where: { id }
            });

            return { success: true };
        }, {
            maxWait: 5000,
            timeout: 20000
        });

    } catch (error: any) {
        console.error("Delete Order Error:", error);
        return { 
            success: false, 
            error: error.message || "حدث خطأ أثناء محاولة حذف الطلب" 
        };
    }
}

export async function updateOrderShippingFromTable(
    orderId: number,
    shippingCompanyName: string,
    shippingPrice: number,
    moneyTransferCommission: number,
    otherCommissions: number,
    fatihData?: {
        typeId?: number | null;
        cityTargetId?: number | null;
        weightId?: number | null;
        sizeId?: number | null;
        trackingNumber?: string | null;
        packageCount?: number | null;
        recipientName?: string | null;
        recipientPhone?: string | null;
        recipientAddress?: string | null;
        codAmount?: number | null;
        codCurrency?: string | null;
        insuranceBreakage?: boolean | null;
        insuranceLoss?: boolean | null;
        feePayer?: "sender" | "recipient" | null;
        receiveAtBranch?: boolean | null;
        note?: string | null;
    } | null,
    babelData?: {
        receiverName?: string | null;
        phoneCountry?: string | null;
        phone?: string | null;
        address?: string | null;
        neighbourhoodId?: number | null;
        type?: "box" | "envelope" | null;
        weight?: number | null;
        contents?: string | null;
        reference?: string | null;
        deliveryType?: "address" | "hub" | null;
        pickupType?: "address" | "hub" | null;
        codAmount?: number | null;
        codCurrency?: string | null;
        payer?: "sender" | "receiver" | "reseller" | null;
    } | null,
) {
    try {
        const user = await getCurrentSessionUser();
        if (!canManageOrderShipping(user)) {
            return { success: false, error: "غير مصرح لك بتعديل بيانات الشحن" };
        }

        const parsedOrderId = Number(orderId);
        const parsedShippingPrice = Number(shippingPrice || 0);
        const parsedMoneyTransferCommission = Number(moneyTransferCommission || 0);
        const parsedOtherCommissions = Number(otherCommissions || 0);
        const normalizedShippingCompanyName = String(shippingCompanyName || "").trim();

        if (!Number.isInteger(parsedOrderId) || parsedOrderId <= 0) {
            return { success: false, error: "معرّف الطلب غير صالح" };
        }

        if (!normalizedShippingCompanyName) {
            return { success: false, error: "يرجى إدخال اسم شركة الشحن" };
        }

        if (Number.isNaN(parsedShippingPrice) || parsedShippingPrice < 0) {
            return { success: false, error: "سعر الشحن غير صالح" };
        }

        if (Number.isNaN(parsedMoneyTransferCommission) || parsedMoneyTransferCommission < 0) {
            return { success: false, error: "عمولة تحويل الأموال غير صالحة" };
        }

        if (Number.isNaN(parsedOtherCommissions) || parsedOtherCommissions < 0) {
            return { success: false, error: "العمولات الأخرى غير صالحة" };
        }

        const existingOrder = await prisma.order.findUnique({
            where: { id: parsedOrderId },
            include: { items: true, customer: true, user: true, warehouse: true },
        });

        if (!existingOrder) {
            return { success: false, error: "الطلب غير موجود" };
        }

        const isFatih = normalizedShippingCompanyName === FATIH_COMPANY_NAME;
        const isBabelExpress = normalizedShippingCompanyName === BABEL_EXPRESS_COMPANY_NAME;

        let shipping = await prisma.shipping.findFirst({
            where: { name: normalizedShippingCompanyName },
            select: { id: true },
        });

        if (!shipping) {
            shipping = await prisma.shipping.create({
                data: {
                    name: normalizedShippingCompanyName,
                    price: parsedShippingPrice,
                },
                select: { id: true },
            });
        } else {
            await prisma.shipping.update({
                where: { id: shipping.id },
                data: { price: parsedShippingPrice },
            });
        }

        const updatedOrder = await prisma.order.update({
            where: { id: parsedOrderId },
            data: {
                shipping: { connect: { id: shipping.id } },
                shippingPrice: parsedShippingPrice,
                moneyTransferCommission: parsedMoneyTransferCommission,
                otherCommissions: parsedOtherCommissions,
                ...(isFatih
                    ? {
                        fatihCityTargetId: fatihData?.cityTargetId ?? null,
                        fatihWeightId: fatihData?.weightId ?? null,
                        fatihSizeId: fatihData?.sizeId ?? null,
                    }
                    : {}),
            },
            include: { shipping: true, warehouse: true },
        });

        // إنشاء الشحنة تلقائياً في نظام الفاتح عند اختيار شركة الفاتح (POST /shipments — v2)
        if (isFatih) {
            const recipientName = String(fatihData?.recipientName || existingOrder.receiverName || existingOrder.customer?.name || "");
            const recipientPhone = String(fatihData?.recipientPhone || existingOrder.receiverPhone?.[0] || existingOrder.customer?.phone || "").slice(0, 20);
            const recipientAddress = String(fatihData?.recipientAddress || existingOrder.fullAddress || existingOrder.city || "").slice(0, 500);

            const missing: string[] = [];
            if (!fatihData?.cityTargetId) missing.push("مدينة الوجهة");
            if (!fatihData?.weightId) missing.push("الوزن");
            if (!fatihData?.sizeId) missing.push("الحجم");
            if (!fatihData?.typeId) missing.push("نوع الطرد");
            if (!recipientName) missing.push("اسم المستلم");
            if (!recipientPhone) missing.push("هاتف المستلم");
            if (!recipientAddress) missing.push("عنوان المستلم");
            if (!fatihData?.feePayer) missing.push("دافع أجور الشحن");

            if (missing.length > 0) {
                return {
                    success: false,
                    partiallySaved: true,
                    error: `تم حفظ بيانات الشحن، لكن تعذر إنشاء شحنة الفاتح: حقول ناقصة (${missing.join("، ")})`,
                };
            }

            const derivedPackageCount = existingOrder.items.reduce((sum: number, item: any) => sum + (Number(item.quantity) || 1), 0) || 1;
            const packageCount = Number.isInteger(fatihData?.packageCount) && (fatihData?.packageCount as number) >= 1
                ? Math.floor(fatihData!.packageCount as number)
                : derivedPackageCount;
            const codAmount = fatihData?.codAmount != null ? Number(fatihData.codAmount) : Number(existingOrder.finalAmount || 0);
            const codCurrency = String(fatihData?.codCurrency || "USD").trim().toUpperCase() || "USD";

            if (Number.isNaN(codAmount) || codAmount < 0) {
                return {
                    success: false,
                    partiallySaved: true,
                    error: "تم حفظ بيانات الشحن، لكن مبلغ التحصيل غير صالح",
                };
            }

            const manualTrackingNumber = String(fatihData?.trackingNumber || "").trim();
            if (manualTrackingNumber && !/^\d{7}$/.test(manualTrackingNumber)) {
                return {
                    success: false,
                    partiallySaved: true,
                    error: "تم حفظ بيانات الشحن، لكن رقم التتبع يجب أن يتكون من 7 أرقام",
                };
            }
            const note = String(fatihData?.note || "").trim();
            // reference: رقم الطلب لدينا — يُمنع تكراره على شحنة فعّالة لدى الفاتح ويُستخدم كمفتاح Idempotency
            const reference = String(existingOrder.orderNumber || `ORDER-${parsedOrderId}`).slice(0, 100);
            const payload: Record<string, any> = {
                reference,
                recipient: {
                    name: recipientName,
                    phone: recipientPhone,
                    city_id: fatihData?.cityTargetId,
                    address: recipientAddress,
                    pickup_at_branch: fatihData?.receiveAtBranch ?? false,
                },
                package: {
                    type_id: fatihData?.typeId,
                    weight_category_id: fatihData?.weightId,
                    size_category_id: fatihData?.sizeId,
                    count: packageCount,
                },
                shipping_fee_paid_by: fatihData?.feePayer === "sender" ? "sender" : "recipient",
                insurance: {
                    against_breakage: fatihData?.insuranceBreakage ?? false,
                    against_loss: fatihData?.insuranceLoss ?? false,
                },
                // لا تحصيل عندما يكون المبلغ صفراً (cod يكون null لدى الفاتح)
                ...(codAmount > 0 ? { cod: { amount: codAmount, currency: codCurrency } } : {}),
                ...(manualTrackingNumber ? { tracking_number: manualTrackingNumber } : {}),
                ...(note ? { notes: note } : {}),
            };

            const fatihResult = await createFatihShipment(payload);
            if (!fatihResult.success) {
                return {
                    success: false,
                    partiallySaved: true,
                    error: `تم حفظ بيانات الشحن، لكن تعذر إنشاء شحنة الفاتح: ${fatihResult.error}`,
                };
            }

            // الأجور تُحسب عند الفاتح دائماً: مزامنة الأجر المعتمد مع الطلب وشركة الشحن
            const fatihUpdates: Record<string, any> = {
                fatihOrderId: fatihResult.data.orderId ?? null,
                fatihQrCode: fatihResult.data.trackingNumber ?? null,
                fatihCode: fatihResult.data.reference ?? null,
            };
            if (!fatihResult.data.pendingManualPricing && fatihResult.data.shippingFee != null) {
                fatihUpdates.shippingPrice = fatihResult.data.shippingFee;
                await prisma.shipping.update({
                    where: { id: shipping.id },
                    data: { price: fatihResult.data.shippingFee },
                });
            }
            const finalOrder = await prisma.order.update({
                where: { id: parsedOrderId },
                data: fatihUpdates,
                include: { shipping: true, warehouse: true },
            });

            return {
                success: true,
                data: finalOrder,
                fatih: fatihResult.data,
            };
        }

        // إنشاء الشحنة تلقائياً في نظام بابل اكسبريس عند اختيار شركتهم
        if (isBabelExpress) {
            const receiverName = String(babelData?.receiverName || existingOrder.receiverName || existingOrder.customer?.name || "").trim();
            const phoneCountry = String(babelData?.phoneCountry || existingOrder.customer?.countryCode || "").replace(/\D/g, "");
            const phone = String(babelData?.phone || existingOrder.receiverPhone?.[0] || existingOrder.customer?.phone || "").replace(/\D/g, "");
            const address = String(babelData?.address || existingOrder.fullAddress || existingOrder.city || "").trim();
            const type = babelData?.type === "envelope" ? "envelope" : "box";
            const contents = String(babelData?.contents || "").trim();
            const reference = String(babelData?.reference || existingOrder.orderNumber || "").trim();
            const deliveryType = babelData?.deliveryType === "hub" ? "hub" : "address";
            const pickupType = babelData?.pickupType === "hub" ? "hub" : "address";
            const payer = ["sender", "receiver", "reseller"].includes(String(babelData?.payer))
                ? String(babelData?.payer)
                : "reseller";
            const codAmount = babelData?.codAmount != null ? Number(babelData.codAmount) : Number(existingOrder.finalAmount || 0);
            const codCurrency = String(babelData?.codCurrency || "USD").trim().toUpperCase() || "USD";

            // عند type = envelope يجب أن يكون الوزن 1
            const weight = type === "envelope" ? 1 : Number(babelData?.weight || 0);

            const missing: string[] = [];
            if (!receiverName) missing.push("اسم المستلم");
            if (!phoneCountry) missing.push("رمز الدولة للهاتف");
            if (!phone) missing.push("هاتف المستلم");
            if (!address) missing.push("عنوان المستلم");
            if (address && address.length <= 10) missing.push("عنوان المستلم (يجب أن يتجاوز 10 أحرف)");
            if (!contents) missing.push("محتويات الشحنة");
            if (!(weight > 0)) missing.push("الوزن");
            if (!Number.isFinite(codAmount) || codAmount < 0) missing.push("قيمة التحصيل (COD)");

            if (missing.length > 0) {
                return {
                    success: false,
                    partiallySaved: true,
                    error: `تم حفظ بيانات الشحن، لكن تعذر إنشاء شحنة بابل اكسبريس: حقول ناقصة أو غير صالحة (${missing.join("، ")})`,
                };
            }

            const neighbourhoodId = Number.isInteger(Number(babelData?.neighbourhoodId)) && Number(babelData?.neighbourhoodId) > 0
                ? Number(babelData?.neighbourhoodId)
                : null;

            const receiver: Record<string, any> = {
                name: receiverName,
                phone: { country: phoneCountry, phone },
                address,
                ...(neighbourhoodId
                    ? { neighbourhood: { id: neighbourhoodId } }
                    : {}),
            };

            const shipment: Record<string, any> = {
                receiver,
                type,
                parts: [{ weight }],
                contents,
                ...(reference ? { reference } : {}),
                deliveryType,
                pickupType,
                cod: { amount: codAmount, currency: codCurrency },
                payer,
            };

            const babelResult = await createBabelExpressShipment(shipment);
            if (!babelResult.success) {
                return {
                    success: false,
                    partiallySaved: true,
                    error: `تم حفظ بيانات الشحن، لكن تعذر إنشاء شحنة بابل اكسبريس: ${babelResult.error}`,
                };
            }

            await prisma.order.update({
                where: { id: parsedOrderId },
                data: { babelAwb: babelResult.data.awb ?? null },
            });

            return {
                success: true,
                data: updatedOrder,
                babel: babelResult.data,
            };
        }

        return { success: true, data: updatedOrder };
    } catch (error) {
        console.error("Update Order Shipping Error:", error);
        return { success: false, error: "حدث خطأ أثناء تعديل بيانات الشحن" };
    }
}

export async function updateStaus(status:any , id:any, cancelReason?: string | null){
    try {
        const currentUser = await getCurrentSessionUser();
        const nextStatus = String(status || "").trim();
        const orderId = Number(id);

        if (!nextStatus) {
            return { success: false, error: "حالة الطلب غير صالحة" };
        }

        if (!Number.isFinite(orderId)) {
            return { success: false, error: "معرف الطلب غير صالح" };
        }

        const updatedStatus = await prisma.$transaction(async (tx) => {
            const existingOrder = await tx.order.findUnique({
                where: { id: orderId },
                select: {
                    id: true,
                    orderNumber: true,
                    status: true,
                    warehouseId: true,
                    items: {
                        select: {
                            productId: true,
                            quantity: true,
                        },
                    },
                    warehouse: {
                        select: {
                            location: true,
                        },
                    },
                },
            });

            if (!existingOrder) {
                throw new Error("الطلب غير موجود");
            }

            const previousStatus = String(existingOrder.status || "").trim();
            const wasReturned = isStockReturnStatus(previousStatus);
            const willBeReturned = isStockReturnStatus(nextStatus);

            if (!wasReturned && willBeReturned) {
                await applyOrderStockChange(tx, existingOrder, "restore", currentUser?.id, `تغيير حالة الطلب ${existingOrder.orderNumber} إلى "${nextStatus}"`);
            }

            if (wasReturned && !willBeReturned) {
                await applyOrderStockChange(tx, existingOrder, "reserve", currentUser?.id, `تغيير حالة الطلب ${existingOrder.orderNumber} إلى "${nextStatus}"`);
            }

            const nextOrder = await tx.order.update({
                where: { id: orderId },
                data: {
                    status: nextStatus,
                    // حفظ السبب عند حالات الإلغاء/الإرجاع/التعليق، ومسحه عند العودة لحالة نشطة
                    cancelReason: isReasonStatus(nextStatus)
                        ? (String(cancelReason || "").trim() || null)
                        : null,
                },
                select: {
                    id: true,
                    customerId: true,
                    status: true,
                },
            });

            if (previousStatus !== nextStatus) {
                await tx.orderStatusLog.create({
                    data: {
                        orderId,
                        oldStatus: previousStatus,
                        newStatus: nextStatus,
                        userId: currentUser?.id || null,
                    },
                });
            }

            await tx.commission.updateMany({
                where: {
                    orderId,
                    status: {
                        not: "CANCELLED",
                    },
                },
                data: shouldMarkAffiliateCommissionPaid(nextStatus)
                    ? {
                        status: "PAID",
                        paidAt: new Date(),
                    }
                    : {
                        status: "PENDING",
                        paidAt: null,
                    },
            });

            if (isSoldOrderStatus(nextOrder.status)) {
                await tx.customer.update({
                    where: { id: nextOrder.customerId },
                    data: { status: "تم البيع" },
                });
            }

            return nextOrder;
        });

        // الموظف الرقمي: سؤال صاحب الطلب عن سبب الإلغاء/الإرجاع (دون إبطاء الاستجابة)
        const normalizedNextStatus = String(status || "").trim();
        if (["تم الغاء الطلب", "تم إلغاء الطلب", "فشل التسليم مرتجع"].includes(normalizedNextStatus)) {
            void askOrderCancelReason(Number(id), normalizedNextStatus);
        }

        return {success :true , data:updatedStatus}
    } catch (error: any) {
        return { success: false, error: error?.message || "فشل تحديث حالة الطلب" };
    }
}
