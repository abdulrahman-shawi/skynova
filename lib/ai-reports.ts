// توليد التقرير اليومي للوكيل (محمد) — يُستدعى من cron ومن زر "توليد تقرير الآن"
// وحدة خادمية عادية (ليست server actions) — لا تُستدعى من المتصفح
import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { prisma } from "@/lib/prisma";
import { sendPushToUsers } from "@/lib/push";

const DELIVERED_STATUSES = ["تم تسليم الطلب"];
const CANCELLED_RETURNED_STATUSES = ["تم الغاء الطلب", "تم إلغاء الطلب", "فشل التسليم مرتجع"];
const DEFAULT_MODEL = "claude-haiku-4-5";

type DailyStats = {
    dateStr: string;
    totalOrders: number;
    deliveredCount: number;
    deliveredSum: number;
    cancelledCount: number;
    statusBreakdown: { status: string; count: number }[];
    topEmployees: { username: string; count: number; sum: number }[];
    delayedCount: number;
    openEscalations: number;
    pendingInfoCount: number;
};

async function collectDailyStats(): Promise<DailyStats> {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const [todayOrders, delayedCount, openEscalations, pendingInfoCount] = await Promise.all([
        prisma.order.findMany({
            where: { createdAt: { gte: startOfDay } },
            select: {
                status: true,
                finalAmount: true,
                user: { select: { username: true } },
            },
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

    const statusMap = new Map<string, number>();
    for (const order of todayOrders) {
        statusMap.set(order.status, (statusMap.get(order.status) || 0) + 1);
    }

    const employeeMap = new Map<string, { count: number; sum: number }>();
    for (const order of todayOrders) {
        const name = order.user?.username || "غير محدد";
        const entry = employeeMap.get(name) || { count: 0, sum: 0 };
        entry.count += 1;
        entry.sum += Number(order.finalAmount || 0);
        employeeMap.set(name, entry);
    }

    return {
        dateStr: startOfDay.toLocaleDateString("ar-EG", {
            weekday: "long",
            year: "numeric",
            month: "long",
            day: "numeric",
        }),
        totalOrders: todayOrders.length,
        deliveredCount: delivered.length,
        deliveredSum: delivered.reduce((sum, o) => sum + Number(o.finalAmount || 0), 0),
        cancelledCount: cancelled.length,
        statusBreakdown: Array.from(statusMap.entries())
            .map(([status, count]) => ({ status, count }))
            .sort((a, b) => b.count - a.count),
        topEmployees: Array.from(employeeMap.entries())
            .map(([username, v]) => ({ username, count: v.count, sum: v.sum }))
            .sort((a, b) => b.count - a.count)
            .slice(0, 5),
        delayedCount,
        openEscalations,
        pendingInfoCount,
    };
}

// نص التقرير من القالب — يُستخدم كمسودة وكاحتياط إذا فشل تحسين الـ AI
function buildReportText(stats: DailyStats): string {
    const lines = [
        `التقرير اليومي 📊 — ${stats.dateStr}`,
        "",
        `• إجمالي طلبات اليوم: ${stats.totalOrders}`,
        `• المسلّمة: ${stats.deliveredCount} بقيمة ${stats.deliveredSum.toFixed(2)}$`,
        `• الملغاة/المرتجعة: ${stats.cancelledCount}`,
        `• طلبات متأخرة بالشحن (+3 أيام): ${stats.delayedCount}`,
        `• تحويلات بانتظار الإدارة: ${stats.openEscalations}`,
        `• معلومات مجمّعة بانتظار المراجعة: ${stats.pendingInfoCount}`,
    ];

    if (stats.statusBreakdown.length > 0) {
        lines.push("", "توزع الحالات:");
        for (const row of stats.statusBreakdown) {
            lines.push(`• ${row.status}: ${row.count}`);
        }
    }

    if (stats.topEmployees.length > 0) {
        lines.push("", "أنشط الموظفين اليوم:");
        for (const emp of stats.topEmployees) {
            lines.push(`• ${emp.username}: ${emp.count} طلب بقيمة ${emp.sum.toFixed(2)}$`);
        }
    }

    return lines.join("\n");
}

// تحسين صياغة التقرير بشخصية الوكيل — بحد أقصى محاولة واحدة واحتياط للنموذج المتقاعد
async function polishReportWithAI(
    assistant: { systemPrompt: string; model: string },
    draftText: string,
    dateStr: string
): Promise<string> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return draftText;

    const client = new Anthropic({ apiKey, timeout: 30_000 });
    const params = (model: string): Anthropic.MessageCreateParamsNonStreaming => ({
        model,
        max_tokens: 800,
        system: `${assistant.systemPrompt}

---
مهمتك الآن: اكتب التقرير اليومي للإدارة بتاريخ ${dateStr} انطلاقاً من الأرقام المعطاة فقط — لا تضف أرقاماً أو معلومات من عندك. ابدأ بسطر عنوان، ثم ملخص تنفيذي من جملتين، ثم النقاط الرئيسية، واختم بملاحظة أو توصية واحدة إن وُجدت. حافظ على جميع الأرقام كما هي.`,
        messages: [{ role: "user", content: `هذه أرقام اليوم:\n${draftText}` }],
    });

    try {
        let response;
        try {
            response = await client.messages.create(params(assistant.model || DEFAULT_MODEL));
        } catch (error: any) {
            const isRetiredModel =
                error?.status === 404 && String(error?.message || "").includes("not_found_error");
            if (!isRetiredModel) throw error;
            response = await client.messages.create(params(DEFAULT_MODEL));
        }

        const text = response.content
            .filter((block): block is Anthropic.TextBlock => block.type === "text")
            .map((block) => block.text)
            .join("\n")
            .trim();
        return text || draftText;
    } catch (error) {
        console.error("[AI Reports] Polish failed — using template draft:", error);
        return draftText;
    }
}

// جلب الوكيل محمد (أو أول وكيل مفعّل كاحتياط)
async function getReportAssistant() {
    const assistant = await prisma.aIAssistant.findFirst({
        where: { isActive: true, user: { email: "mohammed.ai@skynova.local" } },
        include: { user: { select: { id: true, username: true } } },
    });
    if (assistant) return assistant;

    return prisma.aIAssistant.findFirst({
        where: { isActive: true },
        include: { user: { select: { id: true, username: true } } },
    });
}

// توليد تقرير اليوم وحفظه في مساحة التقارير + إشعار Push للمدراء
export async function generateDailyAIReport() {
    try {
        const assistant = await getReportAssistant();
        if (!assistant) {
            return { success: false, error: "لا يوجد وكيل افتراضي مفعّل" };
        }

        const stats = await collectDailyStats();
        const draftText = buildReportText(stats);
        const content = await polishReportWithAI(assistant, draftText, stats.dateStr);

        const reportDay = new Date();
        reportDay.setHours(0, 0, 0, 0);
        const title = `التقرير اليومي — ${stats.dateStr}`;

        const existing = await prisma.aIReport.findFirst({
            where: { reportDate: reportDay },
            select: { id: true },
        });

        const report = existing
            ? await prisma.aIReport.update({
                  where: { id: existing.id },
                  data: { title, content, assistantId: assistant.id },
              })
            : await prisma.aIReport.create({
                  data: { title, content, reportDate: reportDay, assistantId: assistant.id },
              });

        const admins = await prisma.user.findMany({
            where: { accountType: "ADMIN" },
            select: { id: true },
        });
        void sendPushToUsers(admins.map((a) => a.id), {
            title: `${assistant.displayName}: التقرير اليومي جاهز 📊`,
            body: `طلبات اليوم: ${stats.totalOrders} — المسلّمة: ${stats.deliveredCount}`,
            tag: "skynova-ai-daily-report",
            url: "/dashboard/ai-reports",
        });

        console.log(`[AI Reports] Daily report saved (${report.id})`);
        return { success: true, reportId: report.id };
    } catch (error: any) {
        console.error("[AI Reports] Generate failed:", error);
        return { success: false, error: error?.message || "تعذر توليد التقرير" };
    }
}
