"use server";

// الموظفون الافتراضيون (AI) — استدعاء Claude API من السيرفر فقط
// مفتاح ANTHROPIC_API_KEY يبقى في متغيرات البيئة ولا يصل للمتصفح ولا يُسجل في أي log
//
// محرك الأدوات (Tool Use): قراءة فقط، والصلاحية تُفحص بالكود على صلاحيات
// الموظف البشري الذي يحادث الوكيل — وليس بالاعتماد على تعليمات النموذج.

import Anthropic from "@anthropic-ai/sdk";
import { decrypt } from '@/lib/auth';
import { sendPushToUsers } from '@/lib/push';
import { hasPermission, isAdmin } from '@/lib/utils';
import { prisma } from "@/lib/prisma";
import { cookies } from 'next/headers';

const MAX_HISTORY_MESSAGES = 20;
const MAX_REPLY_TOKENS = 1024;
const MAX_TOOL_ITERATIONS = 5;
const API_TIMEOUT_MS = 60_000;
const HOURLY_REPLY_LIMIT = 30; // حد أقصى لردود الوكيل لكل موظف بالساعة
const DEFAULT_MODEL = "claude-haiku-4-5";

// أسعار التوكنز بالدولار لكل مليون توكن (تقدير التكلفة في ai_logs)
const MODEL_RATES: Record<string, { input: number; output: number }> = {
    "claude-haiku-4-5": { input: 1, output: 5 },
    "claude-sonnet-4-6": { input: 3, output: 15 },
    "claude-sonnet-5-5": { input: 2, output: 10 },
    "claude-opus-4-8": { input: 5, output: 25 },
    "claude-opus-5-5": { input: 4, output: 20 },
};

// إذا كان النموذج المطلوب متقاعداً لدى Anthropic (404 not_found_error)
// نعيد المحاولة مرة واحدة بالنموذج الافتراضي بدل فشل الرد كله
async function createWithModelFallback(
    client: Anthropic,
    params: Anthropic.MessageCreateParamsNonStreaming
) {
    try {
        return await client.messages.create(params);
    } catch (error: any) {
        const isRetiredModel =
            error?.status === 404 && String(error?.message || "").includes("not_found_error");
        if (!isRetiredModel || params.model === DEFAULT_MODEL) throw error;
        return await client.messages.create({ ...params, model: DEFAULT_MODEL });
    }
}

const DELIVERED_STATUSES = ["تم تسليم الطلب"];
const CANCELLED_RETURNED_STATUSES = ["تم الغاء الطلب", "تم إلغاء الطلب", "فشل التسليم مرتجع"];

const userSelect = {
    id: true,
    username: true,
    avatar: true,
    jobTitle: true,
    accountType: true,
} as const;

async function getCurrentSessionUser() {
    try {
        const session = cookies().get('skynova')?.value;
        if (!session) return null;

        const decoded = await decrypt(session);
        if (!decoded?.userId) return null;

        return await prisma.user.findUnique({
            where: { id: String(decoded.userId) },
            include: { permission: true },
        });
    } catch {
        return null;
    }
}

function canViewMessages(user: any) {
    return isAdmin(user) || hasPermission(user, "viewMessages");
}

// موظف المستودع/الإدارة يرى كل الطلبات، وموظف المبيعات طلباته فقط
function canSeeAllOrders(employee: any) {
    return isAdmin(employee)
        || employee?.permission?.accessSyria === true
        || employee?.permission?.accessTurkey === true;
}

function serialize(value: unknown): unknown {
    return JSON.parse(JSON.stringify(value));
}

function estimateCostUSD(model: string, inputTokens: number, outputTokens: number) {
    const rates = MODEL_RATES[model] || MODEL_RATES[DEFAULT_MODEL];
    return Number((((inputTokens * rates.input) + (outputTokens * rates.output)) / 1_000_000).toFixed(6));
}

// ─────────────────────────────────────────────────────────────
// أدوات الوكيل — قراءة فقط. ممنوع أي تعديل/حذف/أسعار/رواتب/إرسال خارجي
// ─────────────────────────────────────────────────────────────

const AI_TOOLS: Anthropic.Tool[] = [
    {
        name: "get_order_status",
        description: "جلب حالة طلب من SKYNOVA برقمه (orderNumber مثل ORD-123 أو المعرف الرقمي). يرجع الحالة والشحن والموظف المسؤول.",
        input_schema: {
            type: "object",
            properties: {
                order_id: { type: "string", description: "رقم الطلب أو معرفه" },
            },
            required: ["order_id"],
        },
    },
    {
        name: "get_product_stock",
        description: "جلب الكمية المتاحة من منتج في كل مستودع بالبحث عن اسمه.",
        input_schema: {
            type: "object",
            properties: {
                product_name: { type: "string", description: "اسم المنتج أو جزء منه" },
            },
            required: ["product_name"],
        },
    },
    {
        name: "get_my_sales",
        description: "جلب ملخص مبيعات الموظف الذي يحادثك (طلباته هو فقط) ضمن فترة زمنية.",
        input_schema: {
            type: "object",
            properties: {
                from: { type: "string", description: "تاريخ البداية YYYY-MM-DD" },
                to: { type: "string", description: "تاريخ النهاية YYYY-MM-DD" },
            },
            required: ["from", "to"],
        },
    },
    {
        name: "list_delayed_orders",
        description: "قائمة الطلبات المتأخرة بالشحن (لم تُسلّم ولم تُلغَ منذ أكثر من N يوماً). للمستودع والإدارة فقط.",
        input_schema: {
            type: "object",
            properties: {
                days: { type: "number", description: "عدد الأيام (الافتراضي 3)" },
            },
            required: [],
        },
    },
    {
        name: "save_pending_info",
        description: "حفظ معلومة جمعتها من الموظف (مثل سبب إلغاء/إرجاع طلب أو نقص معلومات) بانتظار مراجعة الإدارة. لا تعدّل الطلب نفسه أبداً.",
        input_schema: {
            type: "object",
            properties: {
                type: { type: "string", enum: ["CANCEL_REASON", "RETURN_REASON", "MISSING_INFO", "OTHER"], description: "نوع المعلومة" },
                text: { type: "string", description: "نص المعلومة كما ذكرها الموظف" },
                order_id: { type: "string", description: "رقم الطلب إن وجد (اختياري)" },
            },
            required: ["type", "text"],
        },
    },
    {
        name: "escalate_to_owner",
        description: "تحويل موضوع مهم إلى المالك/الإدارة مع ملخص. استخدمه عند طلب الموظف التحدث للإدارة أو عند مشكلة لا تستطيع حلها.",
        input_schema: {
            type: "object",
            properties: {
                reason: { type: "string", description: "سبب التحويل باختصار" },
                summary: { type: "string", description: "ملخص الموضوع كاملاً" },
            },
            required: ["reason", "summary"],
        },
    },
];

async function runToolWithPermissions(
    name: string,
    input: any,
    employee: any
): Promise<Record<string, any>> {
    try {
        switch (name) {
            case "get_order_status": {
                const raw = String(input?.order_id || '').trim();
                if (!raw) return { error: "رقم الطلب مطلوب" };
                const numericId = Number(raw.replace(/\D/g, '')) || 0;

                const order = await prisma.order.findFirst({
                    where: {
                        OR: [
                            { orderNumber: raw },
                            ...(numericId > 0 ? [{ id: numericId }] : []),
                        ],
                    },
                    include: {
                        customer: { select: { name: true } },
                        user: { select: { username: true } },
                        shipping: { select: { name: true } },
                        warehouse: { select: { name: true, location: true } },
                    },
                });

                if (!order) return { error: `لم يتم العثور على الطلب ${raw}` };

                // موظف المبيعات يرى طلباته فقط
                if (!canSeeAllOrders(employee) && order.userId !== employee.id) {
                    return { error: "لا تملك صلاحية الاطلاع على هذا الطلب — يمكنك الاستفسار عن طلباتك فقط" };
                }

                return {
                    orderNumber: order.orderNumber,
                    status: order.status,
                    customer: order.customer?.name || null,
                    employee: order.user?.username || null,
                    shippingCompany: order.shipping?.name || null,
                    warehouse: order.warehouse ? `${order.warehouse.name} (${order.warehouse.location})` : null,
                    finalAmountUSD: order.finalAmount,
                    createdAt: order.createdAt,
                    lastUpdate: order.updatedAt,
                };
            }

            case "get_product_stock": {
                const term = String(input?.product_name || '').trim();
                if (!term) return { error: "اسم المنتج مطلوب" };

                const products = await prisma.product.findMany({
                    where: { name: { contains: term, mode: 'insensitive' }, isArchived: false },
                    take: 5,
                    select: {
                        name: true,
                        stocks: {
                            select: {
                                quantity: true,
                                warehouse: { select: { name: true, location: true } },
                            },
                        },
                    },
                });

                if (products.length === 0) return { error: `لم يتم العثور على منتج يطابق "${term}"` };

                return {
                    products: products.map((p) => ({
                        name: p.name,
                        totalQuantity: p.stocks.reduce((sum, s) => sum + Number(s.quantity || 0), 0),
                        warehouses: p.stocks.map((s) => ({
                            warehouse: `${s.warehouse.name} (${s.warehouse.location})`,
                            quantity: s.quantity,
                        })),
                    })),
                };
            }

            case "get_my_sales": {
                const from = new Date(String(input?.from || ''));
                const to = new Date(String(input?.to || ''));
                if (isNaN(from.getTime()) || isNaN(to.getTime())) {
                    return { error: "صيغة التاريخ يجب أن تكون YYYY-MM-DD" };
                }
                to.setHours(23, 59, 59, 999);

                const orders = await prisma.order.findMany({
                    where: {
                        userId: employee.id, // الموظف نفسه فقط — لا يمكنه رؤية مبيعات غيره
                        createdAt: { gte: from, lte: to },
                    },
                    select: { status: true, finalAmount: true },
                });

                const delivered = orders.filter((o) => DELIVERED_STATUSES.includes(o.status));
                const cancelled = orders.filter((o) => CANCELLED_RETURNED_STATUSES.includes(o.status));

                return {
                    employee: employee.username,
                    from: input.from,
                    to: input.to,
                    totalOrders: orders.length,
                    deliveredOrders: delivered.length,
                    cancelledOrReturned: cancelled.length,
                    deliveredAmountUSD: Number(delivered.reduce((sum, o) => sum + Number(o.finalAmount || 0), 0).toFixed(2)),
                    totalAmountUSD: Number(orders.reduce((sum, o) => sum + Number(o.finalAmount || 0), 0).toFixed(2)),
                };
            }

            case "list_delayed_orders": {
                if (!canSeeAllOrders(employee)) {
                    return { error: "هذه الأداة متاحة لموظفي المستودع والإدارة فقط" };
                }

                const days = Math.max(1, Number(input?.days || 3));
                const cutoff = new Date();
                cutoff.setDate(cutoff.getDate() - days);

                const orders = await prisma.order.findMany({
                    where: {
                        createdAt: { lt: cutoff },
                        status: {
                            notIn: [...DELIVERED_STATUSES, ...CANCELLED_RETURNED_STATUSES],
                        },
                    },
                    orderBy: { createdAt: 'asc' },
                    take: 30,
                    select: {
                        orderNumber: true,
                        status: true,
                        createdAt: true,
                        customer: { select: { name: true } },
                        user: { select: { username: true } },
                        shipping: { select: { name: true } },
                    },
                });

                const now = Date.now();
                return {
                    daysThreshold: days,
                    count: orders.length,
                    orders: orders.map((o) => ({
                        orderNumber: o.orderNumber,
                        status: o.status,
                        customer: o.customer?.name || null,
                        employee: o.user?.username || null,
                        shippingCompany: o.shipping?.name || null,
                        ageDays: Math.floor((now - new Date(o.createdAt).getTime()) / 86_400_000),
                    })),
                };
            }

            case "save_pending_info": {
                const type = String(input?.type || 'OTHER');
                const text = String(input?.text || '').trim();
                if (!text) return { error: "نص المعلومة مطلوب" };

                let orderId: number | null = null;
                if (input?.order_id) {
                    const raw = String(input.order_id).trim();
                    const numericId = Number(raw.replace(/\D/g, '')) || 0;
                    const order = await prisma.order.findFirst({
                        where: { OR: [{ orderNumber: raw }, ...(numericId > 0 ? [{ id: numericId }] : [])] },
                        select: { id: true },
                    });
                    orderId = order?.id ?? null;
                }

                await prisma.aIPendingInfo.create({
                    data: {
                        employeeId: employee.id,
                        orderId,
                        type: ["CANCEL_REASON", "RETURN_REASON", "MISSING_INFO", "OTHER"].includes(type) ? type : "OTHER",
                        text: text.slice(0, 4000),
                    },
                });

                return { saved: true, message: "تم حفظ المعلومة بانتظار مراجعة الإدارة — لم يتم تعديل الطلب" };
            }

            case "escalate_to_owner": {
                const reason = String(input?.reason || '').trim();
                const summary = String(input?.summary || '').trim();
                if (!reason || !summary) return { error: "السبب والملخص مطلوبان" };

                await prisma.aIEscalation.create({
                    data: {
                        employeeId: employee.id,
                        reason: reason.slice(0, 500),
                        summary: summary.slice(0, 4000),
                    },
                });

                // تنبيه فوري لكل مدراء النظام
                const admins = await prisma.user.findMany({
                    where: { accountType: 'ADMIN' },
                    select: { id: true },
                });
                void sendPushToUsers(admins.map((a) => a.id), {
                    title: "تحويل من الموظف الرقمي",
                    body: `${reason} — من ${employee.username}`,
                    tag: "skynova-ai-escalation",
                    url: "/dashboard/communication",
                });

                return { escalated: true, message: "تم تحويل الموضوع للإدارة وسيتابعونه" };
            }

            default:
                return { error: `أداة غير معروفة: ${name}` };
        }
    } catch (error: any) {
        return { error: error?.message || "تعذر تنفيذ الأداة" };
    }
}

// ─────────────────────────────────────────────────────────────
// سجل الاستدعاءات — ai_logs (لا يُسجل المفتاح أبداً)
// ─────────────────────────────────────────────────────────────

async function writeAILog(entry: {
    assistantId?: string | null;
    employeeId?: string | null;
    conversationId?: string | null;
    model?: string | null;
    toolsUsed?: string[];
    inputTokens?: number;
    outputTokens?: number;
    durationMs?: number;
    success: boolean;
    error?: string | null;
}) {
    try {
        await prisma.aILog.create({
            data: {
                assistantId: entry.assistantId || null,
                employeeId: entry.employeeId || null,
                conversationId: entry.conversationId || null,
                model: entry.model || null,
                toolsUsed: entry.toolsUsed?.length ? JSON.stringify(entry.toolsUsed) : null,
                inputTokens: entry.inputTokens || 0,
                outputTokens: entry.outputTokens || 0,
                costUSD: estimateCostUSD(entry.model || DEFAULT_MODEL, entry.inputTokens || 0, entry.outputTokens || 0),
                durationMs: entry.durationMs || 0,
                success: entry.success,
                error: entry.error ? String(entry.error).slice(0, 1000) : null,
            },
        });
    } catch (error) {
        console.error("AILog write failed:", error);
    }
}

// توليد رد الموظف الافتراضي في محادثة فردية — يستدعيه العميل بعد إرسال رسالة لحساب AI
export async function requestAIReply(conversationId: string) {
    const startedAt = Date.now();
    let logContext: { assistantId?: string; employeeId?: string; conversationId?: string; model?: string } = {};

    try {
        const currentUser = await getCurrentSessionUser();
        if (!currentUser || !canViewMessages(currentUser)) {
            return { success: false, error: "لا تملك صلاحية استخدام مركز التواصل" };
        }
        logContext.employeeId = currentUser.id;
        logContext.conversationId = String(conversationId || '');

        const conversation = await prisma.chatConversation.findUnique({
            where: { id: String(conversationId || '') },
            include: {
                participants: {
                    include: {
                        user: {
                            select: {
                                ...userSelect,
                                permission: true,
                                aiAssistant: true,
                            },
                        },
                    },
                },
            },
        });

        if (!conversation || conversation.type !== "DIRECT") {
            return { success: false, error: "الرد التلقائي متاح في المحادثات الفردية فقط" };
        }

        const meParticipant = conversation.participants.find((p) => p.userId === currentUser.id);
        if (!meParticipant) {
            return { success: false, error: "أنت لست عضواً في هذه المحادثة" };
        }

        const aiParticipant = conversation.participants.find(
            (p) => p.user?.aiAssistant
        );
        if (!aiParticipant || !aiParticipant.user.aiAssistant) {
            return { success: false, error: "لا يوجد موظف افتراضي في هذه المحادثة" };
        }

        const assistant = aiParticipant.user.aiAssistant;
        logContext.assistantId = assistant.id;

        // زر الإيقاف: الوكيل المتوقف لا يرد
        if (!assistant.isActive) {
            return { success: true, data: null, skipped: true };
        }

        const aiUserId = aiParticipant.userId;
        const model = assistant.model || process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
        logContext.model = model;

        // حد أقصى للرسائل بالساعة لكل موظف
        const oneHourAgo = new Date(Date.now() - 3_600_000);
        const recentReplies = await prisma.aILog.count({
            where: {
                employeeId: currentUser.id,
                createdAt: { gt: oneHourAgo },
                success: true,
            },
        });
        if (recentReplies >= HOURLY_REPLY_LIMIT) {
            return { success: false, error: "وصلت للحد الأقصى من الرسائل لهذه الساعة — حاول لاحقاً" };
        }

        // منع التكرار: لا نولّد رداً إذا كانت آخر رسالة من الـ AI نفسه
        const lastMessage = await prisma.chatMessage.findFirst({
            where: { conversationId: conversation.id },
            orderBy: { createdAt: 'desc' },
            select: { senderId: true },
        });
        if (!lastMessage || lastMessage.senderId === aiUserId) {
            return { success: true, data: null, skipped: true };
        }

        // آخر رسائل المحادثة كسياق للنموذج
        const historyDesc = await prisma.chatMessage.findMany({
            where: { conversationId: conversation.id },
            orderBy: { createdAt: 'desc' },
            take: MAX_HISTORY_MESSAGES,
            include: { sender: { select: { id: true, username: true } } },
        });

        const claudeMessages: Anthropic.MessageParam[] = historyDesc
            .reverse()
            .map((message) => {
                const isAI = message.senderId === aiUserId;
                const text = message.type === "TEXT"
                    ? message.content
                    : message.type === "IMAGE"
                        ? "[أرسل صورة]"
                        : `[أرسل ملفاً: ${message.fileName || "ملف"}]`;
                return {
                    role: isAI ? ("assistant" as const) : ("user" as const),
                    content: isAI ? text : `${message.sender?.username || "موظف"}: ${text}`,
                };
            });

        while (claudeMessages.length > 0 && claudeMessages[0].role === "assistant") {
            claudeMessages.shift();
        }
        if (claudeMessages.length === 0) {
            return { success: true, data: null, skipped: true };
        }

        // تعليمات النظام + سياق ديناميكي (اسم الموظف، قسمه، تاريخ اليوم)
        const today = new Date().toLocaleDateString('ar-EG', {
            weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
        });
        const systemPrompt = `${assistant.systemPrompt}

---
معلومات السياق الحالي:
- اسم الموظف الذي يحادثك الآن: ${currentUser.username}
- مسماه الوظيفي: ${currentUser.jobTitle || "غير محدد"}
- تاريخ اليوم: ${today}
- استخدم الأدوات المتاحة للإجابة من بيانات حقيقية، وإذا رفضت الأداة بسبب الصلاحية فأخبر الموظف بلطف أنها خارج صلاحياته.`;

        const apiKey = process.env.ANTHROPIC_API_KEY;
        if (!apiKey) {
            throw new Error("ANTHROPIC_API_KEY غير مضبوط في متغيرات البيئة على السيرفر");
        }

        const client = new Anthropic({ apiKey, timeout: API_TIMEOUT_MS });

        // حلقة الأدوات: حد أقصى 5 دورات
        const messages: Anthropic.MessageParam[] = [...claudeMessages];
        const toolsUsed: string[] = [];
        let totalInputTokens = 0;
        let totalOutputTokens = 0;
        let replyText = "";

        for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
            const response = await createWithModelFallback(client, {
                model,
                max_tokens: MAX_REPLY_TOKENS,
                system: systemPrompt,
                tools: AI_TOOLS,
                messages,
            });

            totalInputTokens += response.usage?.input_tokens || 0;
            totalOutputTokens += response.usage?.output_tokens || 0;

            if (response.stop_reason !== "tool_use") {
                replyText = response.content
                    .filter((block): block is Anthropic.TextBlock => block.type === "text")
                    .map((block) => block.text)
                    .join("\n")
                    .trim();
                break;
            }

            messages.push({ role: "assistant", content: response.content });

            const toolResults: Anthropic.ToolResultBlockParam[] = [];
            for (const block of response.content) {
                if (block.type !== "tool_use") continue;
                toolsUsed.push(block.name);
                const output = await runToolWithPermissions(block.name, block.input, currentUser);
                toolResults.push({
                    type: "tool_result",
                    tool_use_id: block.id,
                    content: JSON.stringify(output),
                });
            }
            messages.push({ role: "user", content: toolResults });
        }

        if (!replyText) {
            replyText = "ما قدرت أكمل هالطلب — حوّلته للإدارة ورح يتابعوا معك.";
            await prisma.aIEscalation.create({
                data: {
                    employeeId: currentUser.id,
                    reason: "تجاوز حد دورات الأدوات",
                    summary: `الوكيل لم يصل لرد نهائي بعد ${MAX_TOOL_ITERATIONS} دورات في المحادثة ${conversation.id}`,
                },
            }).catch(() => {});
        }

        await writeAILog({
            ...logContext,
            toolsUsed,
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            durationMs: Date.now() - startedAt,
            success: true,
        });

        const [message] = await prisma.$transaction([
            prisma.chatMessage.create({
                data: {
                    conversationId: conversation.id,
                    senderId: aiUserId,
                    type: "TEXT",
                    content: replyText || "عذراً، لم أتمكن من صياغة رد مناسب.",
                },
                include: { sender: { select: userSelect } },
            }),
            prisma.chatConversation.update({
                where: { id: conversation.id },
                data: { lastMessageAt: new Date() },
            }),
            prisma.chatParticipant.update({
                where: { id: aiParticipant.id },
                data: { lastReadAt: new Date() },
            }),
        ]);

        // إشعار Push للمشاركين البشر
        try {
            const humanIds = conversation.participants
                .map((p) => p.user)
                .filter((u) => u && u.id !== aiUserId && u.id !== currentUser.id)
                .map((u) => u.id);
            void sendPushToUsers(humanIds, {
                title: assistant.displayName,
                body: replyText.slice(0, 150),
                tag: `skynova-chat-${conversation.id}`,
                url: `/dashboard/communication?chat=${conversation.id}`,
            });
        } catch {
            // فشل الإشعار لا يعطّل الرد
        }

        return { success: true, data: serialize(message) };
    } catch (error: any) {
        console.error("AI Reply Error:", error);
        await writeAILog({
            ...logContext,
            durationMs: Date.now() - startedAt,
            success: false,
            error: error?.message || "unknown error",
        });
        return { success: false, error: "تعذر الحصول على رد من الموظف الافتراضي حالياً" };
    }
}
