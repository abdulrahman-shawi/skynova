// رسائل الموظف الرقمي الاستباقية — تُستدعى من node-cron (lib/cron.ts) ومن هوك حالات الطلبات
// وحدة خادمية عادية (ليست server actions) — لا تُستدعى من المتصفح
import { prisma } from "@/lib/prisma";
import { sendPushToUsers } from "@/lib/push";

const DELIVERED_STATUSES = ["تم تسليم الطلب"];
const CANCELLED_RETURNED_STATUSES = ["تم الغاء الطلب", "تم إلغاء الطلب", "فشل التسليم مرتجع"];

// جلب الوكيل محمد (أو أول وكيل مفعّل كاحتياط)
async function getActiveAssistant(email: string) {
    const assistant = await prisma.aIAssistant.findFirst({
        where: { isActive: true, user: { email } },
        include: { user: { select: { id: true, username: true } } },
    });
    if (assistant) return assistant;

    return prisma.aIAssistant.findFirst({
        where: { isActive: true },
        include: { user: { select: { id: true, username: true } } },
    });
}

async function getOrCreateDirectConversationId(aiUserId: string, employeeId: string) {
    const existing = await prisma.chatConversation.findFirst({
        where: {
            type: "DIRECT",
            AND: [
                { participants: { some: { userId: aiUserId } } },
                { participants: { some: { userId: employeeId } } },
            ],
        },
        select: { id: true },
    });
    if (existing) return existing.id;

    const conversation = await prisma.chatConversation.create({
        data: {
            type: "DIRECT",
            createdById: aiUserId,
            participants: {
                create: [
                    { userId: aiUserId, role: "ADMIN" },
                    { userId: employeeId, role: "ADMIN" },
                ],
            },
        },
        select: { id: true },
    });
    return conversation.id;
}

// نشر رسالة من الوكيل لموظف + إشعار Push
export async function postMessageFromAssistant(
    assistantUserId: string,
    assistantName: string,
    employeeId: string,
    content: string
) {
    const conversationId = await getOrCreateDirectConversationId(assistantUserId, employeeId);

    await prisma.$transaction([
        prisma.chatMessage.create({
            data: { conversationId, senderId: assistantUserId, type: "TEXT", content },
        }),
        prisma.chatConversation.update({
            where: { id: conversationId },
            data: { lastMessageAt: new Date() },
        }),
    ]);

    void sendPushToUsers([employeeId], {
        title: assistantName,
        body: content.slice(0, 150),
        tag: `skynova-chat-${conversationId}`,
        url: `/dashboard/communication?chat=${conversationId}`,
    });

    return conversationId;
}

// هل أرسل الوكيل رسالة تحتوي نصاً معيناً اليوم؟ (لمنع التكرار)
async function alreadySentToday(assistantUserId: string, needle: string) {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const found = await prisma.chatMessage.findFirst({
        where: {
            senderId: assistantUserId,
            content: { contains: needle },
            createdAt: { gte: startOfDay },
        },
        select: { id: true },
    });
    return Boolean(found);
}

// 17:30 (السبت–الخميس): سؤال التقرير اليومي لموظفي المبيعات
export async function sendDailyReportQuestions() {
    const assistant = await getActiveAssistant("mohammed.ai@skynova.local");
    if (!assistant) return { sent: 0 };

    const salesEmployees = await prisma.user.findMany({
        where: {
            accountType: { in: ["STAFF", "MANAGER"] },
            aiAssistant: null,
            OR: [
                { permission: { is: { viewOrders: true } } },
                { jobTitle: { contains: "مبيعات" } },
            ],
        },
        select: { id: true, username: true },
    });

    let sent = 0;
    for (const employee of salesEmployees) {
        try {
            await postMessageFromAssistant(
                assistant.user.id,
                assistant.displayName,
                employee.id,
                `مساء الخير ${employee.username} 🌟\nحان وقت التقرير اليومي — كيف كان يومك؟ أخبرني بعدد الطلبات التي أتممتها وأي مشكلة واجهتك وسأسجّلها للإدارة.`
            );
            sent++;
        } catch (error) {
            console.error(`Daily report question failed for ${employee.username}:`, error);
        }
    }

    console.log(`[AI] Daily report questions sent: ${sent}`);
    return { sent };
}

// فحص ساعي: الطلبات المتأخرة بالشحن (+3 أيام) → تنبيه موظفي المستودع
export async function checkDelayedShippingOrders() {
    const assistant = await getActiveAssistant("mohammed.ai@skynova.local");
    if (!assistant) return { notified: 0 };

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 3);

    const delayedOrders = await prisma.order.findMany({
        where: {
            createdAt: { lt: cutoff },
            status: { notIn: [...DELIVERED_STATUSES, ...CANCELLED_RETURNED_STATUSES] },
        },
        orderBy: { createdAt: "asc" },
        take: 20,
        select: { orderNumber: true, status: true, createdAt: true },
    });

    if (delayedOrders.length === 0) return { notified: 0 };

    // المستهدفون: ماسة وحمزة إن وُجدا، وإلا موظفو المستودع (accessSyria/accessTurkey)
    let targets = await prisma.user.findMany({
        where: {
            aiAssistant: null,
            OR: [{ username: { contains: "ماسة" } }, { username: { contains: "حمزة" } }],
        },
        select: { id: true, username: true },
    });

    if (targets.length === 0) {
        targets = await prisma.user.findMany({
            where: {
                aiAssistant: null,
                OR: [
                    { permission: { is: { accessSyria: true } } },
                    { permission: { is: { accessTurkey: true } } },
                ],
            },
            select: { id: true, username: true },
        });
    }

    if (targets.length === 0) return { notified: 0 };

    const now = Date.now();
    let notified = 0;
    for (const order of delayedOrders) {
        if (await alreadySentToday(assistant.user.id, order.orderNumber)) continue;

        const ageDays = Math.floor((now - new Date(order.createdAt).getTime()) / 86_400_000);
        const content = `تنبيه تأخير شحن ⏰\nالطلب ${order.orderNumber} ما زال بحالة "${order.status}" منذ ${ageDays} أيام. يرجى المتابعة وإفادتي بأي مستجدات.`;

        for (const target of targets) {
            try {
                await postMessageFromAssistant(assistant.user.id, assistant.displayName, target.id, content);
            } catch (error) {
                console.error(`Delayed order notify failed for ${target.username}:`, error);
            }
        }
        notified++;
    }

    console.log(`[AI] Delayed orders notified: ${notified}`);
    return { notified };
}

// 18:30: ملخص يومي للمالك (مدراء النظام)
export async function sendOwnerDailySummary() {
    const assistant = await getActiveAssistant("mohammed.ai@skynova.local");
    if (!assistant) return { sent: 0 };

    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const [todayOrders, delayedCount, openEscalations, pendingInfoCount] = await Promise.all([
        prisma.order.findMany({
            where: { createdAt: { gte: startOfDay } },
            select: { status: true, finalAmount: true },
        }),
        prisma.order.count({
            where: {
                createdAt: { lt: new Date(Date.now() - 3 * 86_400_000) },
                status: { notIn: [...DELIVERED_STATUSES, ...CANCELLED_RETURNED_STATUSES] },
            },
        }),
        prisma.aIEscalation.count({ where: { status: "OPEN" } }),
        prisma.aIPendingInfo.count({ where: { status: "PENDING" } }),
    ]);

    const delivered = todayOrders.filter((o) => DELIVERED_STATUSES.includes(o.status));
    const cancelled = todayOrders.filter((o) => CANCELLED_RETURNED_STATUSES.includes(o.status));
    const deliveredSum = delivered.reduce((sum, o) => sum + Number(o.finalAmount || 0), 0);

    const content = [
        "الملخص اليومي 📊",
        `• طلبات اليوم: ${todayOrders.length}`,
        `• المسلّمة: ${delivered.length} بقيمة ${deliveredSum.toFixed(2)}$`,
        `• الملغاة/المرتجعة: ${cancelled.length}`,
        `• طلبات متأخرة بالشحن (+3 أيام): ${delayedCount}`,
        `• تحويلات بانتظارك: ${openEscalations}`,
        `• معلومات مجمّعة بانتظار المراجعة: ${pendingInfoCount}`,
    ].join("\n");

    const admins = await prisma.user.findMany({
        where: { accountType: "ADMIN" },
        select: { id: true },
    });

    let sent = 0;
    for (const admin of admins) {
        try {
            await postMessageFromAssistant(assistant.user.id, assistant.displayName, admin.id, content);
            sent++;
        } catch (error) {
            console.error("Owner summary failed:", error);
        }
    }

    console.log(`[AI] Owner daily summary sent: ${sent}`);
    return { sent };
}

// عند إلغاء/إرجاع طلب: سؤال الموظف صاحب الطلب عن السبب (يُستدعى من server/order.ts)
export async function askOrderCancelReason(orderId: number, newStatus: string) {
    try {
        const assistant = await getActiveAssistant("mohammed.ai@skynova.local");
        if (!assistant) return;

        const order = await prisma.order.findUnique({
            where: { id: Number(orderId) },
            select: { orderNumber: true, userId: true, user: { select: { aiAssistant: true } } },
        });

        if (!order?.userId || order.user?.aiAssistant) return;

        // لا تكرر السؤال لنفس الطلب اليوم
        if (await alreadySentToday(assistant.user.id, order.orderNumber)) return;

        const isReturn = newStatus.includes("مرتجع") || newStatus.includes("فشل");
        await postMessageFromAssistant(
            assistant.user.id,
            assistant.displayName,
            order.userId,
            `مرحباً 👋\nلاحظت أن الطلب ${order.orderNumber} تم ${isReturn ? "إرجاعه" : "إلغاؤه"} — ما السبب لو سمحت؟ سأحفظ إجابتك للإدارة (دون تعديل الطلب).`
        );
    } catch (error) {
        console.error("Ask cancel reason failed:", error);
    }
}
