// src/actions/analytics.ts
"use server"
import { prisma } from "@/lib/prisma";
import { hasPermission, isAdmin } from "@/lib/utils";
import { cookies } from "next/headers";
import { decrypt } from "@/lib/auth";

const DEFAULT_TURKEY_EXCHANGE_RATE = 44;
const normalizeOrderAmountToUSD = (amount: number, warehouseLocation?: string | null, exchangeRate: number = DEFAULT_TURKEY_EXCHANGE_RATE, sypExchangeRate: number = 0) => {
  const value = Number(amount || 0);
  const location = String(warehouseLocation || "").trim();
  if (location === "تركيا") {
    const safeRate = Number(exchangeRate) > 0 ? Number(exchangeRate) : DEFAULT_TURKEY_EXCHANGE_RATE;
    return value / safeRate;
  }
  // الطلبات السورية الجديدة مسعرة بالليرة السورية وتُقسم على لقطة سعر الصرف؛ القديمة بدون لقطة تُعتبر بالدولار
  if (location === "سوريا") {
    const safeSypRate = Number(sypExchangeRate) > 0 ? Number(sypExchangeRate) : 0;
    return safeSypRate > 0 ? value / safeSypRate : value;
  }
  return value;
};
const NON_REVENUE_STATUSES = ["تم الغاء الطلب", "فشل التسليم مرتجع"];
const DELIVERED_ORDER_STATUSES = ["تم تسليم الطلب", "تم التسليم", "تم استلام الطلب"];
const PENDING_ORDER_STATUSES = ["معلق / نقص معلومات"];

const resolveOrderExchangeRate = (
  orderLike: { usdToTryRateAtOrder?: number | null },
  fallbackExchangeRate: number = DEFAULT_TURKEY_EXCHANGE_RATE
) => {
  const snapshotRate = Number(orderLike?.usdToTryRateAtOrder || 0);
  if (snapshotRate > 0) return snapshotRate;
  return DEFAULT_TURKEY_EXCHANGE_RATE;
};

const getTurkeyExchangeRateFromSettings = async () => {
//  اشرح الكود بالتفصيل الممل وان احتوت الشرح على كلمة أجنبية أنزل سطر:
// 1. هذا الكود هو دالة غير متزامنة (async function) تُستخدم لجلب سعر صرف الدولار الأمريكي مقابل الليرة التركية من قاعدة البيانات باستخدام Prisma.
// 2. في البداية، يتم تعريف ثابت DEFAULT_TURKEY_EXCHANGE_RATE بقيمة 44، والذي يُستخدم كقيمة افتراضية في حال عدم وجود سعر صرف صالح في قاعدة البيانات.
// 3. داخل الدالة، يتم استخدام Prisma للوصول إلى جدول generalSetting وجلب أول سجل (findFirst) مع ترتيب تصاعدي حسب id.
// 4. يتم اختيار الحقل usdToTryRate فقط من السجل الذي تم جلبه.
// 5. بعد جلب البيانات، يتم تحويل قيمة usdToTryRate إلى رقم باستخدام Number()، وإذا كانت القيمة غير موجودة أو غير صالحة، يتم تعيينها إلى 0.
// 6. يتم التحقق مما إذا كانت القيمة المحولة أكبر من 0، فإذا كانت كذلك، يتم إرجاعها كسعر الصرف الحالي، وإلا يتم إرجاع القيمة الافتراضية DEFAULT_TURKEY_EXCHANGE_RATE.
//
  try {
    const settings = await prisma.generalSetting.findFirst({
      orderBy: { id: "asc" },
      select: { usdToTryRate: true },
    });

    const rate = Number(settings?.usdToTryRate || 0);
    return rate > 0 ? rate : DEFAULT_TURKEY_EXCHANGE_RATE;
  } catch (error) {
    return DEFAULT_TURKEY_EXCHANGE_RATE;
  }
};

const getOrderAmountFromItemsInUSD = (order: {
  finalAmount?: number | null;
  discount?: number | null;
  usdToTryRateAtOrder?: number | null;
  usdToSypRateAtOrder?: number | null;
  manualCreatedAt?: Date | null;
  warehouse?: { location?: string | null } | null;
  items?: Array<{ quantity?: number | null; price?: number | null; discount?: number | null }>;
}, exchangeRate: number = DEFAULT_TURKEY_EXCHANGE_RATE) => {
  const effectiveRate = resolveOrderExchangeRate(order, exchangeRate);
  const sypSnapshotRate = Number((order as any)?.usdToSypRateAtOrder || 0);
  const items = Array.isArray(order.items) ? order.items : [];

  if (items.length === 0) {
    return normalizeOrderAmountToUSD(Number(order.finalAmount || 0), order.warehouse?.location, effectiveRate, sypSnapshotRate);
  }

  const itemsTotal = items.reduce((sum, item) => {
    const quantity = Math.max(0, Number(item.quantity || 0));
    const unitPrice = Number(item.price || 0);
    const unitDiscount = Number(item.discount || 0);
    const netUnitPrice = Math.max(0, unitPrice - unitDiscount);
    const rawLineAmount = netUnitPrice * quantity;
    return sum + rawLineAmount;
  }, 0);

  const globalDiscount = Math.max(0, Number(order.discount || 0));
  const finalOrderAmount = Math.max(0, itemsTotal - globalDiscount);
  return normalizeOrderAmountToUSD(finalOrderAmount, order.warehouse?.location, effectiveRate, sypSnapshotRate);
};

const getOrderEffectiveDate = (orderLike: { manualCreatedAt?: Date | null; createdAt?: Date | null }) => {
  const value = orderLike?.manualCreatedAt || orderLike?.createdAt;
  const parsed = value ? new Date(value) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
};

type OrderDateFilter = {
  startDate?: string;
  endDate?: string;
  warehouseLocation?: "سوريا" | "تركيا";
};

type EmployeeReportPeriod = "day" | "week" | "month" | "custom";

type EmployeeReportFilter = {
  period?: EmployeeReportPeriod;
  startDate?: string;
  endDate?: string;
};

const buildOrderDateWhere = (dateFilter?: OrderDateFilter) => {
  const startDate = dateFilter?.startDate ? new Date(dateFilter.startDate) : undefined;
  const endDate = dateFilter?.endDate ? new Date(dateFilter.endDate) : undefined;

  if (startDate && Number.isNaN(startDate.getTime())) return undefined;
  if (endDate && Number.isNaN(endDate.getTime())) return undefined;

  if (startDate) {
    startDate.setHours(0, 0, 0, 0);
  }

  if (endDate) {
    endDate.setHours(23, 59, 59, 999);
  }

  if (!startDate && !endDate) return undefined;

  return {
    ...(startDate ? { gte: startDate } : {}),
    ...(endDate ? { lte: endDate } : {}),
  };
};

const buildWarehouseScope = (warehouseLocation?: string) => {
  const normalized = String(warehouseLocation || "").trim();
  if (normalized !== "سوريا" && normalized !== "تركيا") return undefined;
  return { warehouse: { location: normalized } };
};

const buildPeriodRange = (period: EmployeeReportPeriod) => {
  const now = new Date();
  const start = new Date(now);
  const end = new Date(now);

  if (period === "day") {
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);
    return { start, end };
  }

  if (period === "week") {
    start.setDate(now.getDate() - 6);
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);
    return { start, end };
  }

  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  end.setHours(23, 59, 59, 999);
  return { start, end };
};

const buildEmployeeRange = (filter?: EmployeeReportFilter) => {
  const period = filter?.period || "month";
  if (period !== "custom") {
    return buildPeriodRange(period);
  }

  const start = filter?.startDate ? new Date(filter.startDate) : null;
  const end = filter?.endDate ? new Date(filter.endDate) : null;

  if (!start || Number.isNaN(start.getTime()) || !end || Number.isNaN(end.getTime())) {
    return buildPeriodRange("month");
  }

  const normalizedStart = new Date(start);
  const normalizedEnd = new Date(end);
  normalizedStart.setHours(0, 0, 0, 0);
  normalizedEnd.setHours(23, 59, 59, 999);

  if (normalizedStart > normalizedEnd) {
    return buildPeriodRange("month");
  }

  return { start: normalizedStart, end: normalizedEnd };
};

// src/actions/analytics.ts
export async function GetSalesByStatusAction(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const turkeyExchangeRate = await getTurkeyExchangeRateFromSettings();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found" };

    const canViewAll = isAdmin(user) || Boolean(user.permission?.viewOrders);
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);
    const whereClause = {
      ...(canViewAll ? {} : { userId: userId }),
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
      ...(warehouseScope ? warehouseScope : {}),
    };

    const orders = await prisma.order.findMany({
      where: whereClause,
      include: {
        customer: true,
        warehouse: {
          select: {
            location: true,
          }
        },
        items: {
          select: {
            quantity: true,
            price: true,
            discount: true,
          }
        },
        warranties: {
          select: {
            id: true,
            type: true,
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    const statusGroups: Record<string, any> = {};
    const replacementOrdersDetails: any[] = [];
    let replacementOrdersAmount = 0;
    let totalRevenue = 0;
    let lostRevenue = 0;

    // عدادات الحالات المطلوبة
    let cancelledCount = 0;
    let missingInfoCount = 0;
    let failedReturnCount = 0;

    orders.forEach(order => {
      const orderAmountUSD = getOrderAmountFromItemsInUSD(order, turkeyExchangeRate);

      if (!statusGroups[order.status]) {
        statusGroups[order.status] = {
          status: order.status,
          count: 0,
          amount: 0,
          ordersDetails: []
        };
      }

      statusGroups[order.status].count += 1;
      statusGroups[order.status].amount += orderAmountUSD;

      const orderDetails = {
        id: order.id,
        orderNumber: order.orderNumber,
        customerName: order.customer.name,
        amount: orderAmountUSD,
        isWarrantyReplacement: order.warranties.length > 0,
      };

      statusGroups[order.status].ordersDetails.push(orderDetails);

      // تجميع طلبات الكفالة (تبديل) في حالة مستقلة بغض النظر عن حالة الطلب
      if (orderDetails.isWarrantyReplacement) {
        replacementOrdersDetails.push(orderDetails);
        replacementOrdersAmount += orderAmountUSD;
      }

      if (order.status === "تم الغاء الطلب") {
        cancelledCount++;
        lostRevenue += orderAmountUSD;
      } else if (order.status === "معلق / نقص معلومات") {
        missingInfoCount++;
      } else if (order.status === "فشل التسليم مرتجع") {
        failedReturnCount++;
        lostRevenue += orderAmountUSD;
      } else {
        totalRevenue += orderAmountUSD;
      }
    });

    const data = Object.values(statusGroups);

    // حالة افتراضية تجمع كل طلبات التبديل المنشأة من صفحة الكفالة
    if (replacementOrdersDetails.length > 0) {
      data.unshift({
        status: "طلبات التبديل",
        count: replacementOrdersDetails.length,
        amount: replacementOrdersAmount,
        ordersDetails: replacementOrdersDetails,
      });
    }

    return {
      success: true,
      data,
      summary: {
        totalRevenue,
        lostRevenue,
        grossTotal: totalRevenue + lostRevenue,
        cancelledCount,      // عدد الملغاة
        missingInfoCount,    // عدد نقص المعلومات
        failedReturnCount    // عدد المرتجع
      }
    };
  } catch (error) {
    console.error(error);
    return { success: false, error: "Internal Server Error" };
  }
}

export async function GetSalesTimelineAction(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const turkeyExchangeRate = await getTurkeyExchangeRateFromSettings();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found" };

    const canViewAll = isAdmin(user) || Boolean(user.permission?.viewOrders);
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);
    const whereClause = {
      ...(canViewAll ? {} : { userId: userId }),
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
      ...(warehouseScope ? warehouseScope : {}),
    };

    const orders = await prisma.order.findMany({
      where: whereClause,
      select: {
        status: true,
        createdAt: true,
        finalAmount: true,
        discount: true,
        usdToTryRateAtOrder: true,
        usdToSypRateAtOrder: true,
        warehouse: {
          select: {
            location: true,
          }
        },
        items: {
          select: {
            quantity: true,
            price: true,
            discount: true,
          }
        },
        warranties: {
          select: {
            id: true,
          }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    const timeline: Record<string, any> = {};

    orders.forEach(order => {
      const orderAmountUSD = getOrderAmountFromItemsInUSD(order, turkeyExchangeRate);
      const date = new Date(order.createdAt);
      const monthYear = `${date.getMonth() + 1}-${date.getFullYear()}`;

      if (!timeline[monthYear]) {
        timeline[monthYear] = {
          label: new Intl.DateTimeFormat('ar-EG', { month: 'long', year: 'numeric' }).format(date),
          statuses: {}
        };
      }

      if (!timeline[monthYear].statuses[order.status]) {
        timeline[monthYear].statuses[order.status] = {
          count: 0,
          amount: 0,
          warrantyCount: 0
        };
      }

      timeline[monthYear].statuses[order.status].count += 1;
      timeline[monthYear].statuses[order.status].amount += orderAmountUSD;
      if (order.warranties.length > 0) {
        timeline[monthYear].statuses[order.status].warrantyCount += 1;

        // حالة افتراضية تجمع كل طلبات التبديل المنشأة من صفحة الكفالة
        if (!timeline[monthYear].statuses["طلبات التبديل"]) {
          timeline[monthYear].statuses["طلبات التبديل"] = {
            count: 0,
            amount: 0,
            warrantyCount: 0
          };
        }
        timeline[monthYear].statuses["طلبات التبديل"].count += 1;
        timeline[monthYear].statuses["طلبات التبديل"].amount += orderAmountUSD;
        timeline[monthYear].statuses["طلبات التبديل"].warrantyCount += 1;
      }
    });

    return {
      success: true,
      data: Object.values(timeline)
    };
  } catch (error) {
    console.error(error);
    return { success: false, error: "Internal Server Error" };
  }
}

// server/analytics.ts
export async function GetCustomerAcquisition(userId: string) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found" };

    const canViewCustomers = isAdmin(user) || Boolean(user.permission?.viewCustomers);
    const customerWhere = canViewCustomers ? {} : { users: { some: { id: userId } } };

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const newCustomers = await prisma.customer.groupBy({
      by: ['createdAt'],
      _count: { id: true },
      where: {
        createdAt: { gte: thirtyDaysAgo },
        ...customerWhere
      },
      orderBy: { createdAt: 'asc' }
    });

    return { success: true, data: newCustomers };
  } catch (error) {
    console.error("Error in GetCustomerAcquisition:", error);
    return { success: false, data: [] };
  }
}

export async function GetCustomerAcquisitionMonth(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found" };

    const canViewCustomers = isAdmin(user) || Boolean(user.permission?.viewCustomers);
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const customerWhere = {
      ...(canViewCustomers ? {} : { users: { some: { id: userId } } }),
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
    };

    // جلب جميع العملاء (أو يمكنك تحديد فترة زمنية أطول مثل آخر سنة)
    const customers = await prisma.customer.findMany({
      where: customerWhere,
      select: { createdAt: true },
      orderBy: { createdAt: 'asc' }
    });

    // تجميع العملاء حسب الشهر (YYYY-MM)
    const monthlyGroups: Record<string, number> = {};

    customers.forEach(c => {
      const date = new Date(c.createdAt);
      // إنشاء مفتاح فريد للشهر والسنة للترتيب
      const key = `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, '0')}`;
      monthlyGroups[key] = (monthlyGroups[key] || 0) + 1;
    });

    // تحويل الكائن إلى مصفوفة مرتبة للرسم البياني
    const chartData = Object.entries(monthlyGroups)
      .sort(([a], [b]) => a.localeCompare(b)) // التأكد من ترتيب الشهور زمنياً
      .map(([key, count]) => {
        const [year, month] = key.split('-');
        const date = new Date(parseInt(year), parseInt(month) - 1);
        return {
          date: new Intl.DateTimeFormat('ar-EG', { month: 'long', year: 'numeric' }).format(date),
          "العملاء الجدد": count
        };
      });

    return { success: true, data: chartData };
  } catch (error) {
    console.error("Error in GetCustomerAcquisitionMonth:", error);
    return { success: false, data: [] };
  }
}

export async function GetTopCustomers(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found" };

    const canViewCustomers = isAdmin(user) || Boolean(user.permission?.viewCustomers);
    const createdAtFilter = buildOrderDateWhere(dateFilter);

    const groupedOrders = await prisma.order.groupBy({
      by: ['customerId'],
      where: {
        ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
        ...(canViewCustomers ? {} : { customer: { users: { some: { id: userId } } } }),
      },
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
      take: 10,
    });

    const customerIds = groupedOrders.map((row) => row.customerId);
    if (customerIds.length === 0) {
      return { success: true, data: [] };
    }

    const customers = await prisma.customer.findMany({
      where: { id: { in: customerIds } },
      select: { id: true, name: true },
    });

    const customerMap = new Map(customers.map((row) => [row.id, row.name]));

    const topCustomers = groupedOrders.map((row) => ({
      id: row.customerId,
      name: customerMap.get(row.customerId) || 'عميل غير معروف',
      _count: { orders: row._count.id || 0 },
    }));

    return { success: true, data: topCustomers };
  } catch (error) {
    console.error("Error in GetTopCustomers:", error);
    return { success: false, data: [] };
  }
}

// export async function GetSalesByCity(userId: string, dateFilter?: OrderDateFilter) {
//   try {
//     const turkeyExchangeRate = await getTurkeyExchangeRateFromSettings();
//     const user = await prisma.user.findUnique({
//       where: { id: userId },
//       include: { permission: true }
//     });

//     const canViewAll = isAdmin(user) || Boolean(user?.permission?.viewOrders);
//     const createdAtFilter = buildOrderDateWhere(dateFilter);
//     const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);
//     const whereClause = {
//       ...(canViewAll ? {} : { userId: userId }),
//       ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
//       ...(warehouseScope ? warehouseScope : {}),
//     };

//     const orders = await prisma.order.findMany({
//       where: whereClause,
//       select: {
//         finalAmount: true,
//         usdToTryRateAtOrder: true,
//         usdToSypRateAtOrder: true,
//         warehouse: {
//           select: {
//             location: true,
//           }
//         }
//       }
//     });

//     const groupedByWarehouseCountry = orders.reduce((acc, order) => {
//       const warehouseCountry = String(order.warehouse?.location || "غير محدد").trim() || "غير محدد";

//       if (!acc[warehouseCountry]) {
//         acc[warehouseCountry] = {
//           location: warehouseCountry,
//           _count: { id: 0 },
//           _sum: { finalAmount: 0 },
//         };
//       }

//       acc[warehouseCountry]._count.id += 1;
//       const effectiveRate = resolveOrderExchangeRate(order, turkeyExchangeRate);
//       acc[warehouseCountry]._sum.finalAmount += normalizeOrderAmountToUSD(
//         Number(order.finalAmount || 0),
//         order.warehouse?.location,
//         effectiveRate
//       );
//       return acc;
//     }, {} as Record<string, { location: string; _count: { id: number }; _sum: { finalAmount: number } }>);

//     const citySales = Object.values(groupedByWarehouseCountry).sort(
//       (a, b) => (b._sum.finalAmount || 0) - (a._sum.finalAmount || 0)
//     );

//     return { success: true, data: citySales };
//   } catch (error) {
//     return { success: false, data: [] };
//   }
// }

export async function GetSalesByCity(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const turkeyExchangeRate = await getTurkeyExchangeRateFromSettings();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    const canViewAll = isAdmin(user) || Boolean(user?.permission?.viewOrders);
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);

    // تحديث شروط البحث لتعمل مع التاريخ اليدوي
    const whereClause = {
      ...(canViewAll ? {} : { userId: userId }),
      ...(warehouseScope ? warehouseScope : {}),
      ...(createdAtFilter ? {
        OR: [
          { manualCreatedAt: createdAtFilter },
          { AND: [
              { manualCreatedAt: null },
              { createdAt: createdAtFilter }
            ]
          }
        ]
      } : {}),
    };

    const orders = await prisma.order.findMany({
      where: whereClause,
      select: {
        finalAmount: true,
        usdToTryRateAtOrder: true,
        usdToSypRateAtOrder: true,
        manualCreatedAt: true, // جلب التاريخ اليدوي
        createdAt: true,       // جلب التاريخ الأصلي
        warehouse: {
          select: {
            location: true,
          }
        }
      }
    });

    const groupedByWarehouseCountry = orders.reduce((acc, order) => {
      const warehouseCountry = String(order.warehouse?.location || "غير محدد").trim() || "غير محدد";

      if (!acc[warehouseCountry]) {
        acc[warehouseCountry] = {
          location: warehouseCountry,
          _count: { id: 0 },
          _sum: { finalAmount: 0 },
        };
      }

      acc[warehouseCountry]._count.id += 1;
      const effectiveRate = resolveOrderExchangeRate(order, turkeyExchangeRate);

      acc[warehouseCountry]._sum.finalAmount += normalizeOrderAmountToUSD(
        Number(order.finalAmount || 0),
        order.warehouse?.location,
        effectiveRate,
        Number(order?.usdToSypRateAtOrder || 0)
      );
      return acc;
    }, {} as Record<string, { location: string; _count: { id: number }; _sum: { finalAmount: number } }>);

    const citySales = Object.values(groupedByWarehouseCountry).sort(
      (a, b) => (b._sum.finalAmount || 0) - (a._sum.finalAmount || 0)
    );

    return { success: true, data: citySales };
  } catch (error) {
    console.error("Error in GetSalesByCity:", error);
    return { success: false, data: [] };
  }
}

export async function GetOrdersByCity(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const turkeyExchangeRate = await getTurkeyExchangeRateFromSettings();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found", data: [] };

    const canViewAll = isAdmin(user) || Boolean(user?.permission?.viewOrders);
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);

    const whereClause = {
      ...(canViewAll ? {} : { userId: userId }),
      ...(warehouseScope ? warehouseScope : {}),
      ...(createdAtFilter ? {
        OR: [
          { manualCreatedAt: createdAtFilter },
          {
            AND: [
              { manualCreatedAt: null },
              { createdAt: createdAtFilter }
            ]
          }
        ]
      } : {}),
    };

    const orders = await prisma.order.findMany({
      where: whereClause,
      select: {
        city: true,
        finalAmount: true,
        usdToTryRateAtOrder: true,
        usdToSypRateAtOrder: true,
        warehouse: {
          select: {
            location: true,
          }
        }
      }
    });

    const groupedByCity = orders.reduce((acc, order) => {
      const cityName = String(order.city || "غير محدد").trim() || "غير محدد";

      if (!acc[cityName]) {
        acc[cityName] = {
          city: cityName,
          _count: { id: 0 },
          _sum: { finalAmount: 0 },
        };
      }

      acc[cityName]._count.id += 1;
      const effectiveRate = resolveOrderExchangeRate(order, turkeyExchangeRate);
      acc[cityName]._sum.finalAmount += normalizeOrderAmountToUSD(
        Number(order.finalAmount || 0),
        order.warehouse?.location,
        effectiveRate,
        Number(order?.usdToSypRateAtOrder || 0)
      );

      return acc;
    }, {} as Record<string, { city: string; _count: { id: number }; _sum: { finalAmount: number } }>);

    const cityOrderAnalytics = Object.values(groupedByCity).sort(
      (a, b) => (b._sum.finalAmount || 0) - (a._sum.finalAmount || 0)
    );

    return { success: true, data: cityOrderAnalytics };
  } catch (error) {
    console.error("Error in GetOrdersByCity:", error);
    return { success: false, data: [] };
  }
}

export async function GetWholesaleActiveRegions(userId: string) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true },
    });

    if (!user) return { success: false, error: "User not found", data: [] };

    const canViewWholesale = isAdmin(user)
      || Boolean(user.permission?.viewCustomers)
      || Boolean(user.permission?.addCustomers)
      || Boolean(user.permission?.editCustomers)
      || Boolean(user.permission?.deleteCustomers);

    if (!canViewWholesale) {
      return { success: false, error: "Unauthorized", data: [] };
    }

    const whereClause = isAdmin(user)
      ? {}
      : {
          OR: [
            { assignedUserId: userId },
            { visits: { some: { userId } } },
          ],
        };

    const customers = await prisma.wholesaleCustomer.findMany({
      where: whereClause,
      select: {
        city: true,
        area: true,
        _count: {
          select: {
            visits: true,
          },
        },
      },
    });

    const grouped = customers.reduce((acc, customer) => {
      const city = String(customer.city || "غير محدد").trim() || "غير محدد";
      const area = String(customer.area || "بدون منطقة").trim() || "بدون منطقة";
      const key = `${city}__${area}`;

      if (!acc[key]) {
        acc[key] = {
          city,
          area,
          customersCount: 0,
          visitsCount: 0,
        };
      }

      acc[key].customersCount += 1;
      acc[key].visitsCount += Number(customer._count?.visits || 0);
      return acc;
    }, {} as Record<string, { city: string; area: string; customersCount: number; visitsCount: number }>);

    const data = Object.values(grouped).sort((a, b) => {
      if (b.customersCount !== a.customersCount) return b.customersCount - a.customersCount;
      return b.visitsCount - a.visitsCount;
    });

    return { success: true, data };
  } catch (error) {
    console.error("Error in GetWholesaleActiveRegions:", error);
    return { success: false, data: [] };
  }
}

export async function GetShippingTotalsByCompany(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const turkeyExchangeRate = await getTurkeyExchangeRateFromSettings();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found", data: [] };

    const canViewAll = isAdmin(user) || Boolean(user?.permission?.viewOrders);
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);

    const whereClause = {
      ...(canViewAll ? {} : { userId: userId }),
      ...(warehouseScope ? warehouseScope : {}),
      ...(createdAtFilter ? {
        OR: [
          { manualCreatedAt: createdAtFilter },
          {
            AND: [
              { manualCreatedAt: null },
              { createdAt: createdAtFilter }
            ]
          }
        ]
      } : {}),
    };

    const orders = await prisma.order.findMany({
      where: whereClause,
      select: {
        shippingPrice: true,
        usdToTryRateAtOrder: true,
        usdToSypRateAtOrder: true,
        shipping: {
          select: {
            name: true,
          }
        },
        warehouse: {
          select: {
            location: true,
          }
        }
      }
    });

    const groupedByCompany = orders.reduce((acc, order) => {
      const companyName = String(order.shipping?.name || "غير محدد").trim() || "غير محدد";
      const effectiveRate = resolveOrderExchangeRate(order, turkeyExchangeRate);
      const shippingValue = normalizeOrderAmountToUSD(
        Number(order.shippingPrice || 0),
        order.warehouse?.location,
        effectiveRate,
        Number(order?.usdToSypRateAtOrder || 0)
      );

      if (!acc[companyName]) {
        acc[companyName] = {
          company: companyName,
          _count: { id: 0 },
          _sum: { shippingTotal: 0 },
        };
      }

      acc[companyName]._count.id += 1;
      acc[companyName]._sum.shippingTotal += shippingValue;
      return acc;
    }, {} as Record<string, { company: string; _count: { id: number }; _sum: { shippingTotal: number } }>);

    const shippingTotals = Object.values(groupedByCompany).sort(
      (a, b) => (b._sum.shippingTotal || 0) - (a._sum.shippingTotal || 0)
    );

    return { success: true, data: shippingTotals };
  } catch (error) {
    console.error("Error in GetShippingTotalsByCompany:", error);
    return { success: false, data: [] };
  }
}

export async function GetDailyExpensesAnalytics(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found", data: [] };

    const isAdminUser = isAdmin(user);
    const canViewExpenses = isAdminUser || Boolean(user?.permission?.viewExpenses);
    if (!canViewExpenses) return { success: true, data: [], summary: { USD: 0, TRY: 0, SYP: 0 } };

    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const allowedPaidOffices: Array<"SYRIA" | "TURKEY"> = [];
    if (user?.permission?.accessSyria === true) allowedPaidOffices.push("SYRIA");
    if (user?.permission?.accessTurkey === true) allowedPaidOffices.push("TURKEY");

    const whereClause: any = {
      type: "DAILY",
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
    };

    if (!isAdminUser) {
      if (allowedPaidOffices.length === 0) {
        return { success: true, data: [], summary: { USD: 0, TRY: 0, SYP: 0 } };
      }

      whereClause.paidFromOffice = { in: allowedPaidOffices };
    }

    const expenses = await prisma.expense.findMany({
      where: whereClause,
      select: {
        amount: true,
        currency: true,
        createdAt: true,
      },
      orderBy: { createdAt: "asc" },
    });

    const grouped = expenses.reduce((acc, expense) => {
      const date = new Date(expense.createdAt).toISOString().split("T")[0];
      const currency = String(expense.currency || "USD").toUpperCase();
      const amount = Number(expense.amount || 0);

      if (!acc[date]) {
        acc[date] = { date, count: 0, USD: 0, TRY: 0, SYP: 0 };
      }

      acc[date].count += 1;
      if (currency === "TRY") acc[date].TRY += amount;
      else if (currency === "SYP") acc[date].SYP += amount;
      else acc[date].USD += amount;

      return acc;
    }, {} as Record<string, { date: string; count: number; USD: number; TRY: number; SYP: number }>);

    const data = Object.values(grouped);
    const summary = data.reduce(
      (acc, row) => {
        acc.USD += Number(row.USD || 0);
        acc.TRY += Number(row.TRY || 0);
        acc.SYP += Number(row.SYP || 0);
        return acc;
      },
      { USD: 0, TRY: 0, SYP: 0 }
    );

    return { success: true, data, summary };
  } catch (error) {
    console.error("Error in GetDailyExpensesAnalytics:", error);
    return { success: false, data: [], summary: { USD: 0, TRY: 0, SYP: 0 } };
  }
}

export async function GetDailySalesCount(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found", data: [] };

    const canViewAll = isAdmin(user) || Boolean(user?.permission?.viewOrders);
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);

    // احتساب الطلبات التي حالتها "تم تسليم الطلب" فقط
    const whereClause = {
      status: "تم تسليم الطلب",
      ...(canViewAll ? {} : { userId: userId }),
      ...(warehouseScope ? warehouseScope : {}),
      ...(createdAtFilter ? {
        OR: [
          { manualCreatedAt: createdAtFilter },
          { AND: [
              { manualCreatedAt: null },
              { createdAt: createdAtFilter }
            ]
          }
        ]
      } : {}),
    };

    const orders = await prisma.order.findMany({
      where: whereClause,
      select: {
        createdAt: true,
        manualCreatedAt: true,
      },
    });

    const grouped = orders.reduce((acc, order) => {
      const effectiveDate = getOrderEffectiveDate(order);
      if (!effectiveDate) return acc;

      const date = effectiveDate.toISOString().split("T")[0];
      acc[date] = (acc[date] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const data = Object.entries(grouped)
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return { success: true, data, summary: { total: orders.length } };
  } catch (error) {
    console.error("Error in GetDailySalesCount:", error);
    return { success: false, data: [], summary: { total: 0 } };
  }
}
// src/actions/analytics.ts

export async function GetCustomerInteractions(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found" };

    const canViewCustomers = isAdmin(user) || Boolean(user.permission?.viewCustomers);

    // 1. فلترة العملاء
    const whereClause = canViewCustomers
      ? {}
      : { users: { some: { id: userId } } };

    // 2. فلترة الرسائل داخل العد (للإحصاء الدقيق)
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const messageFilter = {
      ...(canViewCustomers ? {} : { userId: userId }),
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
    };

    const interactions = await prisma.customer.findMany({
      where: whereClause,
      select: {
        id: true,
        name: true,
        _count: {
          select: {
            message: { where: messageFilter } // الفلترة هنا مهمة جداً
          }
        }
      },
      take: 100
    });

    const topInteractions = interactions
      .sort((a, b) => (b._count?.message || 0) - (a._count?.message || 0))
      .slice(0, 10);

    return { success: true, data: topInteractions };
  } catch (error) {
    console.error("Error:", error);
    return { success: false, error: "Internal Server Error" };
  }
}

export async function GetBestSellingProducts(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found", data: [] };

    const canViewAllOrders = isAdmin(user) || Boolean(user.permission?.viewOrders);
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);

    const bestSellers = await prisma.orderItem.groupBy({
      by: ['productId'],
      where: {
        order: {
          ...(canViewAllOrders ? {} : { userId: userId }),
          ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
          ...(warehouseScope ? warehouseScope : {}),
        },
      },
      _sum: {
        quantity: true,
      },
      orderBy: {
        _sum: {
          quantity: 'desc',
        },
      },
      take: 10,
    });

    const productIds = bestSellers.map((item) => item.productId);
    if (productIds.length === 0) return { success: true, data: [] };

    const products = await prisma.product.findMany({
      where: { id: { in: productIds } },
      select: { id: true, name: true }
    });

    const productNameMap = new Map(products.map((row) => [row.id, row.name]));

    const productsWithDetails = bestSellers.map((item) => ({
      id: item.productId,
      name: productNameMap.get(item.productId) || "منتج غير معروف",
      totalSold: Number(item._sum.quantity || 0),
    }));

    return { success: true, data: productsWithDetails };
  } catch (error) {
    console.error("Error in GetBestSellingProducts:", error);
    return { success: false, data: [] };
  }
}

export async function GetProductInsightsAction(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const turkeyExchangeRate = await getTurkeyExchangeRateFromSettings();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) {
      return { success: false, error: "User not found", data: [], meta: null };
    }

    const canViewAnalytics =
      isAdmin(user) ||
      Boolean(user.permission?.viewAnalytics) ||
      Boolean(user.permission?.viewOrders) ||
      Boolean(user.permission?.viewProducts);

    if (!canViewAnalytics) {
      return { success: true, data: [], meta: null };
    }

    const canViewAllOrders = isAdmin(user) || Boolean(user.permission?.viewOrders);
    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);

    const orderWhere = {
      ...(canViewAllOrders ? {} : { userId }),
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
      ...(warehouseScope ? warehouseScope : {}),
    };

    const warrantyWhere = {
      ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
      ...(warehouseScope ? { warehouse: warehouseScope.warehouse } : {}),
    };

    const [orders, warranties] = await Promise.all([
      prisma.order.findMany({
        where: orderWhere,
        select: {
          id: true,
          status: true,
          discount: true,
          shippingPrice: true,
          moneyTransferCommission: true,
          otherCommissions: true,
          usdToTryRateAtOrder: true,
        usdToSypRateAtOrder: true,
          warehouse: {
            select: {
              location: true,
            }
          },
          commissions: {
            select: {
              amount: true,
              affiliateLink: {
                select: {
                  productId: true,
                }
              }
            }
          },
          items: {
            select: {
              productId: true,
              quantity: true,
              price: true,
              discount: true,
              product: {
                select: {
                  id: true,
                  name: true,
                }
              }
            }
          }
        }
      }),
      prisma.warranty.findMany({
        where: warrantyWhere,
        select: {
          productId: true,
          type: true,
          quantity: true,
          product: {
            select: {
              id: true,
              name: true,
            }
          }
        }
      })
    ]);

    let visits: Array<{ productId: number; visitorId: string; createdAt: Date }> = [];
    try {
      visits = await prisma.adPageVisit.findMany({
        where: createdAtFilter ? { createdAt: createdAtFilter } : undefined,
        select: {
          productId: true,
          visitorId: true,
          createdAt: true,
        }
      });
    } catch (error: any) {
      if (!String(error?.message || "").includes("ad_page_visits")) {
        console.error("Error in GetProductInsightsAction visits:", error);
      }
    }

    let adAttributedOrderItems: Array<{ productId: number; orderId: number }> = [];
    try {
      adAttributedOrderItems = await prisma.orderItem.findMany({
        where: {
          order: {
            ...orderWhere,
            additionalNotes: {
              contains: "source:ad",
            },
          },
        },
        select: {
          productId: true,
          orderId: true,
        }
      });
    } catch (error) {
      console.error("Error in GetProductInsightsAction ad orders:", error);
    }

    type InsightRow = {
      productId: number;
      name: string;
      totalUnits: number;
      revenueUnits: number;
      deliveredUnits: number;
      cancelledUnits: number;
      totalRevenueUSD: number;
      allocatedDiscountUSD: number;
      allocatedExpensesUSD: number;
      estimatedContributionUSD: number;
      orders: Set<number>;
      deliveredOrders: Set<number>;
      cancelledOrders: Set<number>;
      visitors: Set<string>;
      views: number;
      adOrders: Set<number>;
      warrantyRecords: number;
      warrantyQuantity: number;
      replacementQuantity: number;
      maintenanceQuantity: number;
      damagedQuantity: number;
    };

    const insightMap = new Map<number, InsightRow>();

    const getInsightRow = (productId: number, fallbackName?: string | null) => {
      const existing = insightMap.get(productId);
      if (existing) {
        if (!existing.name && fallbackName) {
          existing.name = fallbackName;
        }
        return existing;
      }

      const created: InsightRow = {
        productId,
        name: fallbackName || "منتج غير معروف",
        totalUnits: 0,
        revenueUnits: 0,
        deliveredUnits: 0,
        cancelledUnits: 0,
        totalRevenueUSD: 0,
        allocatedDiscountUSD: 0,
        allocatedExpensesUSD: 0,
        estimatedContributionUSD: 0,
        orders: new Set<number>(),
        deliveredOrders: new Set<number>(),
        cancelledOrders: new Set<number>(),
        visitors: new Set<string>(),
        views: 0,
        adOrders: new Set<number>(),
        warrantyRecords: 0,
        warrantyQuantity: 0,
        replacementQuantity: 0,
        maintenanceQuantity: 0,
        damagedQuantity: 0,
      };

      insightMap.set(productId, created);
      return created;
    };

    for (const order of orders) {
      const warehouseLocation = order.warehouse?.location || null;
      const effectiveRate = resolveOrderExchangeRate(order, turkeyExchangeRate);
      const rawLineTotals = (order.items || []).map((item) => {
        const quantity = Math.max(0, Number(item.quantity || 0));
        const unitPrice = Number(item.price || 0);
        const unitDiscount = Number(item.discount || 0);
        const netUnitPrice = Math.max(0, unitPrice - unitDiscount);
        return {
          productId: item.productId,
          name: item.product?.name || "منتج غير معروف",
          quantity,
          lineSubtotal: Math.max(0, netUnitPrice * quantity),
        };
      });

      const orderSubtotal = rawLineTotals.reduce((sum, row) => sum + row.lineSubtotal, 0);
      const orderDiscount = Math.max(0, Number(order.discount || 0));
      const totalExtraCosts =
        Math.max(0, Number(order.shippingPrice || 0)) +
        Math.max(0, Number(order.moneyTransferCommission || 0)) +
        Math.max(0, Number(order.otherCommissions || 0));

      const affiliateCommissionByProduct = new Map<number, number>();
      for (const commission of order.commissions || []) {
        const productId = Number(commission.affiliateLink?.productId || 0);
        if (!productId) continue;
        const previous = affiliateCommissionByProduct.get(productId) || 0;
        affiliateCommissionByProduct.set(productId, previous + Math.max(0, Number(commission.amount || 0)));
      }

      for (const row of rawLineTotals) {
        const entry = getInsightRow(row.productId, row.name);
        const share = orderSubtotal > 0 ? row.lineSubtotal / orderSubtotal : 0;
        const allocatedDiscount = orderDiscount * share;
        const allocatedExtraCosts = totalExtraCosts * share;
        const rawRevenueAfterDiscount = Math.max(0, row.lineSubtotal - allocatedDiscount);
        const affiliateCommission = affiliateCommissionByProduct.get(row.productId) || 0;

        const revenueUSD = normalizeOrderAmountToUSD(rawRevenueAfterDiscount, warehouseLocation, effectiveRate, Number(order?.usdToSypRateAtOrder || 0));
        const discountUSD = normalizeOrderAmountToUSD(allocatedDiscount, warehouseLocation, effectiveRate, Number(order?.usdToSypRateAtOrder || 0));
        const extraCostsUSD = normalizeOrderAmountToUSD(allocatedExtraCosts + affiliateCommission, warehouseLocation, effectiveRate, Number(order?.usdToSypRateAtOrder || 0));
        const contributionUSD = Math.max(0, revenueUSD - extraCostsUSD);

        entry.totalUnits += row.quantity;
        entry.orders.add(order.id);

        if (NON_REVENUE_STATUSES.includes(order.status)) {
          entry.cancelledUnits += row.quantity;
          entry.cancelledOrders.add(order.id);
        } else {
          entry.revenueUnits += row.quantity;
          entry.totalRevenueUSD += revenueUSD;
          entry.allocatedDiscountUSD += discountUSD;
          entry.allocatedExpensesUSD += extraCostsUSD;
          entry.estimatedContributionUSD += contributionUSD;
        }

        if (DELIVERED_ORDER_STATUSES.includes(order.status)) {
          entry.deliveredUnits += row.quantity;
          entry.deliveredOrders.add(order.id);
        }
      }
    }

    for (const visit of visits) {
      const entry = getInsightRow(visit.productId);
      entry.views += 1;
      entry.visitors.add(String(visit.visitorId || ""));
    }

    for (const adOrderItem of adAttributedOrderItems) {
      const entry = getInsightRow(adOrderItem.productId);
      entry.adOrders.add(adOrderItem.orderId);
    }

    for (const warranty of warranties) {
      const entry = getInsightRow(warranty.productId, warranty.product?.name);
      const quantity = Math.max(0, Number(warranty.quantity || 0));
      entry.warrantyRecords += 1;
      entry.warrantyQuantity += quantity;

      if (warranty.type === "REPLACEMENT") {
        entry.replacementQuantity += quantity;
      } else if (warranty.type === "MAINTENANCE") {
        entry.maintenanceQuantity += quantity;
      } else if (warranty.type === "DAMAGED") {
        entry.damagedQuantity += quantity;
      }
    }

    const data = Array.from(insightMap.values())
      .map((row) => {
        const averageRevenuePerUnit = row.revenueUnits > 0 ? row.totalRevenueUSD / row.revenueUnits : 0;
        const cancellationRate = row.totalUnits > 0 ? (row.cancelledUnits / row.totalUnits) * 100 : 0;
        const warrantyRate = row.deliveredUnits > 0 ? (row.warrantyQuantity / row.deliveredUnits) * 100 : 0;
        const viewsToOrdersRate = row.views > 0 ? (row.adOrders.size / row.views) * 100 : 0;
        const contributionMargin = row.totalRevenueUSD > 0 ? (row.estimatedContributionUSD / row.totalRevenueUSD) * 100 : 0;

        return {
          productId: row.productId,
          name: row.name,
          totalUnits: row.totalUnits,
          revenueUnits: row.revenueUnits,
          deliveredUnits: row.deliveredUnits,
          cancelledUnits: row.cancelledUnits,
          totalRevenueUSD: Number(row.totalRevenueUSD.toFixed(2)),
          allocatedDiscountUSD: Number(row.allocatedDiscountUSD.toFixed(2)),
          allocatedExpensesUSD: Number(row.allocatedExpensesUSD.toFixed(2)),
          estimatedContributionUSD: Number(row.estimatedContributionUSD.toFixed(2)),
          averageRevenuePerUnitUSD: Number(averageRevenuePerUnit.toFixed(2)),
          contributionMargin: Number(contributionMargin.toFixed(2)),
          ordersCount: row.orders.size,
          deliveredOrdersCount: row.deliveredOrders.size,
          cancelledOrdersCount: row.cancelledOrders.size,
          views: row.views,
          uniqueVisitors: row.visitors.size,
          adOrdersCount: row.adOrders.size,
          viewsToOrdersRate: Number(viewsToOrdersRate.toFixed(2)),
          warrantyRecords: row.warrantyRecords,
          warrantyQuantity: row.warrantyQuantity,
          replacementQuantity: row.replacementQuantity,
          maintenanceQuantity: row.maintenanceQuantity,
          damagedQuantity: row.damagedQuantity,
          cancellationRate: Number(cancellationRate.toFixed(2)),
          warrantyRate: Number(warrantyRate.toFixed(2)),
        };
      })
      .sort((first, second) => {
        if (second.totalRevenueUSD !== first.totalRevenueUSD) {
          return second.totalRevenueUSD - first.totalRevenueUSD;
        }
        return second.revenueUnits - first.revenueUnits;
      })
      .slice(0, 20);

    return {
      success: true,
      data,
      meta: {
        productsTracked: data.length,
        totalRevenueUSD: Number(data.reduce((sum, row) => sum + Number(row.totalRevenueUSD || 0), 0).toFixed(2)),
        estimatedContributionUSD: Number(data.reduce((sum, row) => sum + Number(row.estimatedContributionUSD || 0), 0).toFixed(2)),
        totalViews: data.reduce((sum, row) => sum + Number(row.views || 0), 0),
        totalWarrantyQuantity: data.reduce((sum, row) => sum + Number(row.warrantyQuantity || 0), 0),
      }
    };
  } catch (error) {
    console.error("Error in GetProductInsightsAction:", error);
    return { success: false, data: [], meta: null };
  }
}

export async function GetLowStockProducts(userId: string, threshold = 5) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found", data: [] };

    const canViewProducts = isAdmin(user) || Boolean(user.permission?.viewProducts);
    if (!canViewProducts) return { success: true, data: [] };

    const allProducts = await prisma.product.findMany({
      select: {
        id: true,
        name: true,
        stocks: {
          select: {
            quantity: true,
            warehouse: {
              select: {
                location: true,
              }
            }
          }
        }
      }
    });

    const lowStock = allProducts
      .map((product) => {
        const stock = (product.stocks || []).reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
        return {
          id: product.id,
          name: product.name,
          stock,
        };
      })
      .filter((product) => product.stock <= threshold)
      .sort((a, b) => a.stock - b.stock)
      .slice(0, 10);

    return { success: true, data: lowStock };
  } catch (error) {
    console.error("Error in GetLowStockProducts:", error);
    return { success: false, data: [] };
  }
}

export async function GetWarrantyStatusProducts(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found", data: { damaged: [], replacement: [], maintenance: [] }, details: { damaged: [], replacement: [], maintenance: [] } };

    const canViewWarranty = isAdmin(user) || Boolean(user.permission?.viewWarranty);
    if (!canViewWarranty) {
      return { success: true, data: { damaged: [], replacement: [], maintenance: [] }, details: { damaged: [], replacement: [], maintenance: [] } };
    }

    const createdAtFilter = buildOrderDateWhere(dateFilter);
    const warehouseScope = buildWarehouseScope(dateFilter?.warehouseLocation);

    const warrantyRows = await prisma.warranty.findMany({
      where: {
        ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
        ...(warehouseScope ? warehouseScope : {}),
        type: { in: ["DAMAGED", "REPLACEMENT", "MAINTENANCE"] },
      },
      select: {
        id: true,
        productId: true,
        type: true,
        quantity: true,
        notes: true,
        createdAt: true,
        maintenanceLaborCost: true,
        shippingCost: true,
        product: {
          select: {
            name: true,
          }
        },
        customer: {
          select: {
            name: true,
          }
        },
        warehouse: {
          select: {
            name: true,
            location: true,
          }
        },
        order: {
          select: {
            orderNumber: true,
          }
        }
      }
    });

    const damagedMap = new Map<number, { id: number; name: string; records: number; quantity: number }>();
    const replacementMap = new Map<number, { id: number; name: string; records: number; quantity: number }>();
    const maintenanceMap = new Map<number, { id: number; name: string; records: number; quantity: number }>();
    const details = {
      damaged: [] as Array<any>,
      replacement: [] as Array<any>,
      maintenance: [] as Array<any>,
    };

    warrantyRows.forEach((row) => {
      const targetMap = row.type === "DAMAGED"
        ? damagedMap
        : row.type === "REPLACEMENT"
        ? replacementMap
        : maintenanceMap;
      const current = targetMap.get(row.productId) || {
        id: row.productId,
        name: row.product?.name || "منتج غير معروف",
        records: 0,
        quantity: 0,
      };

      current.records += 1;
      current.quantity += Math.max(0, Number(row.quantity || 0));

      targetMap.set(row.productId, current);

      const detailRow = {
        id: row.id,
        productName: row.product?.name || "منتج غير معروف",
        customerName: row.customer?.name || "-",
        warehouseName: row.warehouse?.name || "-",
        warehouseLocation: row.warehouse?.location || "-",
        orderNumber: row.order?.orderNumber || "-",
        quantity: Math.max(0, Number(row.quantity || 0)),
        notes: row.notes || "-",
        createdAt: row.createdAt,
        maintenanceLaborCost: row.maintenanceLaborCost,
        shippingCost: row.shippingCost,
      };

      if (row.type === "DAMAGED") {
        details.damaged.push(detailRow);
      } else if (row.type === "REPLACEMENT") {
        details.replacement.push(detailRow);
      } else {
        details.maintenance.push(detailRow);
      }
    });

    const sortRows = (rows: Array<{ id: number; name: string; records: number; quantity: number }>) =>
      rows
        .sort((first, second) => second.quantity - first.quantity || second.records - first.records)
        .slice(0, 10);

    return {
      success: true,
      data: {
        damaged: sortRows(Array.from(damagedMap.values())),
        replacement: sortRows(Array.from(replacementMap.values())),
        maintenance: sortRows(Array.from(maintenanceMap.values())),
      },
      details,
    };
  } catch (error) {
    console.error("Error in GetWarrantyStatusProducts:", error);
    return { success: false, data: { damaged: [], replacement: [], maintenance: [] }, details: { damaged: [], replacement: [], maintenance: [] } };
  }
}

// المستخدمين الأكثر مبيعا

export async function GetTopSellingUsers() {
  return { success: true, data: [] };
}

export async function GetEmployeeCustomerReport(userId: string, periodOrFilter: EmployeeReportPeriod | EmployeeReportFilter = "month") {
  try {
    const currentUser = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!currentUser) return { success: false, error: "User not found", data: [] };

    const canViewEmployees = isAdmin(currentUser) || Boolean(currentUser.permission?.viewEmployees);
    if (!canViewEmployees) return { success: true, data: [] };

    const normalizedFilter: EmployeeReportFilter =
      typeof periodOrFilter === "string"
        ? { period: periodOrFilter }
        : (periodOrFilter || { period: "month" });

    const periodRange = buildEmployeeRange(normalizedFilter);
    const deliveredStatuses = DELIVERED_ORDER_STATUSES;

    const employees = await prisma.user.findMany({
      select: {
        id: true,
        username: true,
      },
      orderBy: {
        username: "asc",
      }
    });

    if (employees.length === 0) {
      return { success: true, data: [] };
    }

    const employeeIds = employees.map((employee) => employee.id);

    const communicationGroups = await prisma.message.groupBy({
      by: ["userId"],
      where: {
        userId: { in: employeeIds },
        createdAt: {
          gte: periodRange.start,
          lte: periodRange.end,
        },
      },
      _count: {
        _all: true,
      },
    });

    const communicatedCustomersByUser = new Map<string, number>();
    communicationGroups.forEach((item) => {
      communicatedCustomersByUser.set(item.userId, item._count._all || 0);
    });

    const newCustomers = await prisma.customer.findMany({
      where: {
        createdAt: {
          gte: periodRange.start,
          lte: periodRange.end,
        },
      },
      select: {
        users: {
          select: {
            id: true,
          }
        }
      }
    });

    const addedCustomersByUser = new Map<string, number>();
    newCustomers.forEach((customer) => {
      const distinctIds = new Set((customer.users || []).map((user) => user.id));
      distinctIds.forEach((id) => {
        const previous = addedCustomersByUser.get(id) || 0;
        addedCustomersByUser.set(id, previous + 1);
      });
    });

    const deliveredGroups = await prisma.order.groupBy({
      by: ["userId", "customerId"],
      where: {
        userId: { in: employeeIds },
        status: { in: deliveredStatuses },
        createdAt: {
          gte: periodRange.start,
          lte: periodRange.end,
        },
      },
    });

    const deliveredCustomersByUser = new Map<string, number>();
    deliveredGroups.forEach((item) => {
      if (!item.userId) return;
      const previous = deliveredCustomersByUser.get(item.userId) || 0;
      deliveredCustomersByUser.set(item.userId, previous + 1);
    });

    const createdOrdersByUserRows = await prisma.order.groupBy({
      by: ["userId"],
      where: {
        userId: { in: employeeIds },
        createdAt: {
          gte: periodRange.start,
          lte: periodRange.end,
        },
      },
      _count: {
        id: true,
      },
    });

    const createdOrdersByUser = new Map<string, number>();
    createdOrdersByUserRows.forEach((row) => {
      if (!row.userId) return;
      createdOrdersByUser.set(row.userId, row._count.id || 0);
    });

    const data = employees
      .map((employee) => ({
        userId: employee.id,
        name: employee.username || "مستخدم غير معروف",
        communicatedCustomers: communicatedCustomersByUser.get(employee.id) || 0,
        addedCustomers: addedCustomersByUser.get(employee.id) || 0,
        deliveredCustomers: deliveredCustomersByUser.get(employee.id) || 0,
        createdOrders: createdOrdersByUser.get(employee.id) || 0,
      }))
      .sort((a, b) => b.deliveredCustomers - a.deliveredCustomers);

    return {
      success: true,
      data,
      range: {
        startDate: periodRange.start,
        endDate: periodRange.end,
        period: normalizedFilter.period || "month",
      }
    };
  } catch (error) {
    console.error("Error in GetEmployeeCustomerReport:", error);
    return { success: false, data: [], error: "Internal Server Error" };
  }
}

export async function GetTopSellingUsersByPermission(userId: string, dateFilter?: OrderDateFilter) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { permission: true }
    });

    if (!user) return { success: false, error: "User not found", data: [] };
    void dateFilter;
    return { success: true, data: [] };
  } catch (error) {
    console.error("Error in GetTopSellingUsersByPermission:", error);
    return { success: false, error: "User not found", data: [] };
  }
}

export async function GetUserTargetProgress(userId: string, monthKey?: string, clientMonthRange?: { start?: string; end?: string } | null) {
  try {
    const turkeyExchangeRate = await getTurkeyExchangeRateFromSettings();
    const session = cookies().get("skynova")?.value;
    const decoded = session ? await decrypt(session) : null;
    const sessionUserId = String(decoded?.userId || "").trim();
    const requestedUserId = String(userId || "").trim();

    const currentUser = await prisma.user.findUnique({
      where: { id: sessionUserId || requestedUserId },
      include: { permission: true }
    });

    if (!currentUser) return { success: false, data: [], error: "User not found" };

    const isAdminUser = isAdmin(currentUser);
    const isImpersonating = isAdminUser && requestedUserId && requestedUserId !== sessionUserId;
    const effectiveUserId = isImpersonating ? requestedUserId : (sessionUserId || requestedUserId);

    const canViewAllTargets = isAdminUser && !isImpersonating;

    const statusBlacklist = ["تم الغاء الطلب", "فشل التسليم مرتجع"];

    const monthRange = (() => {
      if (!monthKey) return null;
      const match = monthKey.match(/^(\d{4})-(\d{2})$/);
      if (!match) return null;
      const year = Number(match[1]);
      const month = Number(match[2]);
      if (!year || !month) return null;
      // عند توفر نطاق الشهر من المتصفح نستخدمه ليطابق التقرير فلترة صفحة الطلبات (التوقيت المحلي للمستخدم)
      const clientStart = clientMonthRange?.start ? new Date(clientMonthRange.start) : null;
      const clientEnd = clientMonthRange?.end ? new Date(clientMonthRange.end) : null;
      if (clientStart && clientEnd && !Number.isNaN(clientStart.getTime()) && !Number.isNaN(clientEnd.getTime())) {
        return { start: clientStart, end: clientEnd };
      }
      const start = new Date(year, month - 1, 1, 0, 0, 0, 0);
      const end = new Date(year, month, 0, 23, 59, 59, 999);
      return { start, end };
    })();

    const rawTargets = canViewAllTargets
      ? await prisma.userTarget.findMany({
          include: {
            user: { select: { id: true, username: true } },
            products: {
              include: { product: { select: { id: true, name: true } } }
            }
          }
        })
      : await prisma.userTarget.findMany({
          where: { userId: effectiveUserId },
          include: {
            user: { select: { id: true, username: true } },
            products: {
              include: { product: { select: { id: true, name: true } } }
            }
          }
        });

    const now = new Date();
    const targets = rawTargets.filter((target: any) => {
      if (target?.isActive === false) return false;

      const startAt = target?.createdAt ? new Date(target.createdAt) : null;
      const endAt = target?.endedAt ? new Date(target.endedAt) : null;
      if (startAt && Number.isNaN(startAt.getTime())) return false;
      if (endAt && Number.isNaN(endAt.getTime())) return false;

      if (monthRange) {
        // عند اختيار شهر معين: اعرض فقط التاركتات التي يبدأ تاريخها داخل نفس الشهر.
        if (!startAt) return false;
        return startAt >= monthRange.start && startAt <= monthRange.end;
      }

      if (startAt && startAt > now) return false;
      if (endAt && endAt < now) return false;
      return true;
    });

    const dateWhereClause = monthRange ? {
      OR: [
        {
          manualCreatedAt: {
            gte: monthRange.start,
            lte: monthRange.end,
          }
        },
        {
          AND: [
            { manualCreatedAt: null },
            { createdAt: { gte: monthRange.start, lte: monthRange.end } }
          ]
        }
      ]
    } : {};
    const targetUserIds = Array.from(
      new Set(
        targets
          .map((target: any) => String(target?.userId || target?.user?.id || "").trim())
          .filter(Boolean)
      )
    );

    const scopedUserIds = canViewAllTargets ? targetUserIds : [effectiveUserId].filter(Boolean);
    const userOrderScope = scopedUserIds.length > 0
      ? { userId: { in: scopedUserIds } }
      : { userId: effectiveUserId };


    const revenueOrders = await prisma.order.findMany({
      where: {
        ...userOrderScope,
        status: { notIn: statusBlacklist },
        ...dateWhereClause,
      },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        createdAt: true,
        manualCreatedAt: true,
        userId: true,
        finalAmount: true,
        discount: true,
        usdToTryRateAtOrder: true,
        usdToSypRateAtOrder: true,
        shippingPrice: true,
        items: {
          select: {
            quantity: true,
            price: true,
            discount: true,
          }
        },
        warehouse: {
          select: {
            location: true,
          }
        }
      }
    });

    const scopedOrders = await prisma.order.findMany({
      where: {
        ...userOrderScope,
        ...dateWhereClause,
      },
      select: {
        id: true,
        status: true,
        createdAt: true,
        manualCreatedAt: true,
        finalAmount: true,
        discount: true,
        usdToTryRateAtOrder: true,
        usdToSypRateAtOrder: true,
        items: {
          select: {
            quantity: true,
            price: true,
            discount: true,
          }
        },
        warehouse: {
          select: {
            location: true,
          }
        }
      }
    });

    const orderItems = await prisma.orderItem.findMany({
      where: {
        order: {
          ...userOrderScope,
          status: { notIn: statusBlacklist },
          ...dateWhereClause,
        }
      },
      select: {
        orderId: true,
        productId: true,
        quantity: true,
        price: true,
        discount: true,
        product: {
          select: {
            name: true,
          }
        },
        order: {
          select: {
            userId: true,
            orderNumber: true,
            discount: true,
            usdToTryRateAtOrder: true,
        usdToSypRateAtOrder: true,
            createdAt: true,
            manualCreatedAt: true,
            warehouse: {
              select: {
                location: true,
              }
            }
          }
        }
      }
    });

    const countScope = userOrderScope;

    // الطلبات المسلمة: فقط الطلبات التي حالتها "تم تسليم الطلب"
    const deliveredOrdersCount = await prisma.order.count({
      where: {
        ...countScope,
        status: "تم تسليم الطلب",
        ...dateWhereClause,
      }
    });

    // الطلبات الملغاة: فقط الطلبات التي حالتها "تم الغاء الطلب"
    const cancelledOrdersCount = await prisma.order.count({
      where: {
        ...countScope,
        status: "تم الغاء الطلب",
        ...dateWhereClause,
      }
    });

    // الطلبات المرتبطة بالشحن: الطلبات المسندة إلى شركة شحن (shippingId غير فارغ)
    const shippedOrdersCount = await prisma.order.count({
      where: {
        ...countScope,
        shippingId: { not: null },
        ...dateWhereClause,
      }
    });

    const totalOrdersCount = await prisma.order.count({
      where: {
        ...countScope,
        ...dateWhereClause,
      }
    });

    const soldMap = new Map<string, Array<{ createdAt: Date; quantity: number; amount: number }>>();
    const totalSoldByUser = new Map<string, number>();
    const exchangeRateMap = new Map<string, {
      label: string;
      exchangeRate: number | null;
      sourceType: "TRY_CONVERTED" | "SYP_CONVERTED" | "USD_DIRECT";
      revenue: number;
      shipping: number;
      orderIds: Set<number>;
    }>();
    const productBreakdownMap = new Map<string, { productId: number; productName: string; quantity: number; revenue: number; orderIds: Set<number> }>();
    const dailySalesMap = new Map<string, { date: string; revenue: number; quantity: number; orderIds: Set<number> }>();

    const orderItemsRawTotals = new Map<number, number>();
    for (const item of orderItems) {
      const netPrice = Math.max(0, Number(item.price || 0) - Number(item.discount || 0));
      const rawLineAmount = netPrice * Math.max(0, Number(item.quantity || 0));
      const current = orderItemsRawTotals.get(item.orderId) || 0;
      orderItemsRawTotals.set(item.orderId, current + rawLineAmount);
    }

    for (const item of orderItems) {
      const key = `${item.order.userId}:${item.productId}`;
      const netPrice = Math.max(0, Number(item.price || 0) - Number(item.discount || 0));
      const rawLineAmount = netPrice * Math.max(0, Number(item.quantity || 0));
      const orderRawTotal = orderItemsRawTotals.get(item.orderId) || 0;
      const orderGlobalDiscount = Math.max(0, Number(item.order?.discount || 0));
      const discountShare = orderRawTotal > 0 ? (rawLineAmount / orderRawTotal) * orderGlobalDiscount : 0;
      const adjustedLineAmount = Math.max(0, rawLineAmount - discountShare);
      const effectiveRate = resolveOrderExchangeRate(item.order, turkeyExchangeRate);
      const lineAmount = normalizeOrderAmountToUSD(adjustedLineAmount, item.order?.warehouse?.location, effectiveRate, Number(item.order?.usdToSypRateAtOrder || 0));
      const quantity = Math.max(0, Number(item.quantity || 0));
      const list = soldMap.get(key) || [];
      list.push({ createdAt: getOrderEffectiveDate(item.order) || item.order.createdAt, quantity: item.quantity, amount: lineAmount });
      soldMap.set(key, list);

      const productKey = String(item.productId);
      const currentProduct = productBreakdownMap.get(productKey) || {
        productId: Number(item.productId),
        productName: item.product?.name || `#${item.productId}`,
        quantity: 0,
        revenue: 0,
        orderIds: new Set<number>(),
      };
      currentProduct.quantity += quantity;
      currentProduct.revenue += lineAmount;
      currentProduct.orderIds.add(item.orderId);
      productBreakdownMap.set(productKey, currentProduct);

      const orderEffectiveDate = getOrderEffectiveDate(item.order) || new Date(item.order.createdAt);
      const dayKey = orderEffectiveDate.toISOString().slice(0, 10);
      const currentDay = dailySalesMap.get(dayKey) || {
        date: dayKey,
        revenue: 0,
        quantity: 0,
        orderIds: new Set<number>(),
      };
      currentDay.revenue += lineAmount;
      currentDay.quantity += quantity;
      currentDay.orderIds.add(item.orderId);
      dailySalesMap.set(dayKey, currentDay);

      if (item.order.userId) {
        const total = totalSoldByUser.get(item.order.userId) || 0;
        totalSoldByUser.set(item.order.userId, total + lineAmount);
      }
    }

    const data = targets.flatMap((target: any) => {
      const targetUserId = target.user?.id || effectiveUserId;
      const targetStart = target?.createdAt ? new Date(target.createdAt) : new Date(0);
      const targetEnd = target?.endedAt ? new Date(target.endedAt) : new Date();
      const targetEndOfDay = new Date(targetEnd.getFullYear(), targetEnd.getMonth(), targetEnd.getDate(), 23, 59, 59, 999);
      const monthSalesForUser = revenueOrders
        .filter((order) => {
          if (String(order?.userId || "") !== String(targetUserId)) return false;
          const orderDate = getOrderEffectiveDate(order);
          if (!orderDate) return false;
          return orderDate >= targetStart && orderDate <= targetEndOfDay;
        })
        .reduce((sum, order) => sum + getOrderAmountFromItemsInUSD(order, turkeyExchangeRate), 0);
      const userName = target.user?.username || "";

      if (!target.products || target.products.length === 0) {
        return [
          {
            targetId: target.id,
            targetCreatedAt: target.createdAt,
            salesTargetValue: target.salesTargetValue ?? [],
            salesRewardValue: target.salesRewardValue ?? [],
            userId: targetUserId,
            userName,
            productId: 0,
            productName: "",
            requiredQty: 0,
            rewardValue: 0,
            soldQty: 0,
            soldAmount: monthSalesForUser,
            remaining: 0,
            reached: false,
            isValueOnly: true,
          },
        ];
      }

      return target.products.map((item: any) => {
        const key = `${targetUserId}:${item.productId}`;
        const windowStart = targetStart;
        const windowEnd = targetEndOfDay;
        const soldItems = soldMap.get(key) || [];
        const requiredQty = Array.isArray(item.requiredQty) ? item.requiredQty[0] ?? 0 : item.requiredQty ?? 0;
        const rewardValue = Array.isArray(item.rewardValue) ? item.rewardValue[0] ?? 0 : item.rewardValue ?? 0;
        const soldQty = soldItems
          .filter((sold) => sold.createdAt >= windowStart && sold.createdAt <= windowEnd)
          .reduce((sum, sold) => sum + sold.quantity, 0);
        const soldAmount = monthSalesForUser;
        const remaining = Math.max(requiredQty - soldQty, 0);
        return {
          targetId: target.id,
          targetCreatedAt: target.createdAt,
          targetEndedAt: target.endedAt,
          salesTargetValue: target.salesTargetValue ?? [],
          salesRewardValue: target.salesRewardValue ?? [],
          userId: targetUserId,
          userName,
          productId: item.productId,
          productName: item.product?.name || "",
          requiredQty,
          rewardValue,
          soldQty,
          soldAmount,
          remaining,
          reached: soldQty >= requiredQty,
          isValueOnly: false,
        };
      });
    });

    const totalSalesAmount = revenueOrders.reduce((sum, order) => {
      const converted = getOrderAmountFromItemsInUSD(order, turkeyExchangeRate);
      return sum + converted;
    }, 0);
    const totalShippingAmount = revenueOrders.reduce((sum, order) => {
      const effectiveRate = resolveOrderExchangeRate(order, turkeyExchangeRate);
      const shipping = normalizeOrderAmountToUSD(Number(order.shippingPrice || 0), order.warehouse?.location, effectiveRate, Number(order?.usdToSypRateAtOrder || 0));
      return sum + shipping;
    }, 0);
    const netSalesForCommission = Math.max(0, totalSalesAmount - totalShippingAmount);

    for (const order of revenueOrders) {
      const warehouseLocation = String(order.warehouse?.location || "").trim();
      const revenue = getOrderAmountFromItemsInUSD(order, turkeyExchangeRate);
      const effectiveRate = resolveOrderExchangeRate(order, turkeyExchangeRate);
      const shipping = normalizeOrderAmountToUSD(Number(order.shippingPrice || 0), order.warehouse?.location, effectiveRate, Number(order?.usdToSypRateAtOrder || 0));
      const sypSnapshotRate = Number((order as any)?.usdToSypRateAtOrder || 0);
      const isTurkeyOrder = warehouseLocation === "تركيا";
      const isSyriaOrder = warehouseLocation === "سوريا" && sypSnapshotRate > 0;
      const key = isTurkeyOrder ? `TRY:${effectiveRate.toFixed(4)}` : isSyriaOrder ? `SYP:${sypSnapshotRate.toFixed(4)}` : "USD_DIRECT";

      const currentRate = exchangeRateMap.get(key) || {
        label: isTurkeyOrder
          ? `${Number(effectiveRate).toLocaleString("en-US", { maximumFractionDigits: 4 })} TRY`
          : isSyriaOrder
            ? `${Number(sypSnapshotRate).toLocaleString("en-US", { maximumFractionDigits: 2 })} SYP`
            : "USD مباشر",
        exchangeRate: isTurkeyOrder ? Number(effectiveRate) : isSyriaOrder ? sypSnapshotRate : null,
        sourceType: isTurkeyOrder ? "TRY_CONVERTED" : isSyriaOrder ? "SYP_CONVERTED" : "USD_DIRECT",
        revenue: 0,
        shipping: 0,
        orderIds: new Set<number>(),
      };

      currentRate.revenue += revenue;
      currentRate.shipping += shipping;
      currentRate.orderIds.add(order.id);
      exchangeRateMap.set(key, currentRate);
    }

    const statusMap = new Map<string, { status: string; count: number; amount: number }>();
    for (const order of scopedOrders) {
      const amount = getOrderAmountFromItemsInUSD(order, turkeyExchangeRate);
      const currentStatus = statusMap.get(order.status) || {
        status: order.status,
        count: 0,
        amount: 0,
      };
      currentStatus.count += 1;
      currentStatus.amount += amount;
      statusMap.set(order.status, currentStatus);
    }

    // احتساب الطلبات المعلقة (معلقة / نقص معلومات) وقيمتها ضمن نفس نطاق الشهر
    const pendingOrders = scopedOrders.filter((order) => PENDING_ORDER_STATUSES.includes(order.status));
    const pendingOrdersCount = pendingOrders.length;
    const pendingOrdersAmount = Number(
      pendingOrders.reduce((sum, order) => sum + getOrderAmountFromItemsInUSD(order, turkeyExchangeRate), 0).toFixed(2)
    );

    const exchangeRateBreakdown = Array.from(exchangeRateMap.values())
      .map((row) => ({
        label: row.label,
        exchangeRate: row.exchangeRate,
        sourceType: row.sourceType,
        revenue: Number(row.revenue.toFixed(2)),
        shipping: Number(row.shipping.toFixed(2)),
        netRevenue: Number(Math.max(0, row.revenue - row.shipping).toFixed(2)),
        ordersCount: row.orderIds.size,
      }))
      .sort((a, b) => {
        if (a.sourceType === b.sourceType) {
          return b.revenue - a.revenue;
        }
        return a.sourceType === "TRY_CONVERTED" ? -1 : 1;
      });

    const productBreakdown = Array.from(productBreakdownMap.values())
      .map((row) => ({
        productId: row.productId,
        productName: row.productName,
        quantity: row.quantity,
        revenue: Number(row.revenue.toFixed(2)),
        ordersCount: row.orderIds.size,
      }))
      .sort((a, b) => b.revenue - a.revenue);

    const dailySalesBreakdown = Array.from(dailySalesMap.values())
      .map((row) => ({
        date: row.date,
        quantity: row.quantity,
        revenue: Number(row.revenue.toFixed(2)),
        ordersCount: row.orderIds.size,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const statusBreakdown = Array.from(statusMap.values())
      .map((row) => ({
        status: row.status,
        count: row.count,
        amount: Number(row.amount.toFixed(2)),
      }))
      .sort((a, b) => b.count - a.count);

    const targetUser = await prisma.user.findUnique({
      where: { id: effectiveUserId },
      select: { salesCommissionPercent: true }
    });

    const assignedCommissionPercent = Number(targetUser?.salesCommissionPercent || 0);
    const totalCommissionAmount = (netSalesForCommission * assignedCommissionPercent) / 100;
    const commissionPercent = netSalesForCommission > 0
      ? Number(((totalCommissionAmount / netSalesForCommission) * 100).toFixed(2))
      : 0;

    const targetRewardsByTargetId = new Map<string, {
      salesTargetValue: number[];
      salesRewardValue: number[];
      soldAmount: number;
      productRewardAmount: number;
    }>();

    for (const row of data) {
      const targetId = String(row?.targetId || "").trim();
      if (!targetId) continue;

      const currentTarget = targetRewardsByTargetId.get(targetId) || {
        salesTargetValue: [],
        salesRewardValue: [],
        soldAmount: 0,
        productRewardAmount: 0,
      };

      currentTarget.salesTargetValue = Array.isArray(row?.salesTargetValue)
        ? row.salesTargetValue.map((value: any) => Number(value || 0)).filter((value: number) => Number.isFinite(value) && value > 0)
        : currentTarget.salesTargetValue;
      currentTarget.salesRewardValue = Array.isArray(row?.salesRewardValue)
        ? row.salesRewardValue.map((value: any) => Number(value || 0)).filter((value: number) => Number.isFinite(value) && value >= 0)
        : currentTarget.salesRewardValue;
      currentTarget.soldAmount = Math.max(currentTarget.soldAmount, Number(row?.soldAmount || 0));

      if (!row?.isValueOnly && row?.reached) {
        currentTarget.productRewardAmount += Number(row?.rewardValue || 0);
      }

      targetRewardsByTargetId.set(targetId, currentTarget);
    }

    const totalProductRewardAmount = Number(
      Array.from(targetRewardsByTargetId.values()).reduce((sum, row) => sum + Number(row.productRewardAmount || 0), 0).toFixed(2)
    );

    const totalSalesRewardAmount = Number(
      Array.from(targetRewardsByTargetId.values())
        .reduce((sum, row) => {
          let matchedReward = 0;
          const maxPairs = Math.min(row.salesTargetValue.length, row.salesRewardValue.length);

          for (let index = 0; index < maxPairs; index += 1) {
            const targetValue = Number(row.salesTargetValue[index] || 0);
            const rewardValue = Number(row.salesRewardValue[index] || 0);

            if (targetValue > 0 && row.soldAmount >= targetValue) {
              matchedReward = Math.max(matchedReward, rewardValue);
            }
          }

          return sum + matchedReward;
        }, 0)
        .toFixed(2)
    );

    return {
      success: true,
      data,
      summary: {
        totalSalesAmount,
        totalShippingAmount,
        netSalesForCommission,
        totalOrdersCount,
        deliveredOrdersCount,
        pendingOrdersCount,
        pendingOrdersAmount,
        cancelledOrdersCount,
        shippedOrdersCount,
        totalCommissionAmount,
        commissionPercent,
        assignedCommissionPercent,
        totalSalesRewardAmount,
        totalProductRewardAmount,
        totalBonusAmount: Number((totalSalesRewardAmount + totalProductRewardAmount).toFixed(2)),
        exchangeRateBreakdown,
        productBreakdown,
        dailySalesBreakdown,
        statusBreakdown
      }
    };
  } catch (error) {
    console.error("Error in GetUserTargetProgress:", error);
    return { success: false, data: [], error: "Internal Server Error" };
  }
}

export async function GetEmployeeActivitySummary(userId: string, filter: EmployeeReportFilter = { period: "month" }) {
  try {
    const currentUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true },
    });

    if (!currentUser) {
      return { success: false, error: "User not found", data: null };
    }

    const periodRange = buildEmployeeRange(filter);

    const [messagesCount, ordersCount, addedCustomersCount] = await Promise.all([
      prisma.message.count({
        where: {
          userId,
          createdAt: { gte: periodRange.start, lte: periodRange.end },
        },
      }),
      prisma.order.count({
        where: {
          userId,
          createdAt: { gte: periodRange.start, lte: periodRange.end },
        },
      }),
      prisma.customer.count({
        where: {
          createdAt: { gte: periodRange.start, lte: periodRange.end },
          users: { some: { id: userId } },
        },
      }),
    ]);

    return {
      success: true,
      data: {
        userId,
        userName: currentUser.username,
        communicatedMessages: messagesCount,
        createdOrders: ordersCount,
        addedCustomers: addedCustomersCount,
      },
      range: {
        startDate: periodRange.start,
        endDate: periodRange.end,
        period: filter.period || "month",
      },
    };
  } catch (error) {
    console.error("Error in GetEmployeeActivitySummary:", error);
    return { success: false, data: null, error: "Internal Server Error" };
  }
}