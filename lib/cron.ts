import "server-only";
import cron from "node-cron";
import { prisma } from "@/lib/prisma";
import {
  checkDelayedShippingOrders,
  sendDailyReportQuestions,
  sendOwnerDailySummary,
} from "@/lib/ai-proactive";
import { generateDailyAIReport } from "@/lib/ai-reports";

declare global {
  // eslint-disable-next-line no-var
  var __monthlyTargetCronStarted: boolean | undefined;
}

if (!global.__monthlyTargetCronStarted) {
  global.__monthlyTargetCronStarted = true;

  cron.schedule(
    "0 0 1 * *",
    async () => {
      try {
        await prisma.userTarget.updateMany({
          where: { isActive: true },
          data: { isActive: false, endedAt: new Date() },
        });
      } catch (error) {
        console.error("Monthly target freeze failed:", error);
      }
    },
    {
      timezone: "UTC",
    }
  );

  // ─── مهام الموظف الرقمي (محمد) — التوقيت المحلي للخادم ───

  // 17:30 من السبت إلى الخميس: سؤال التقرير اليومي لموظفي المبيعات (الجمعة عطلة)
  cron.schedule("30 17 * * 6,0,1,2,3,4", async () => {
    try {
      await sendDailyReportQuestions();
    } catch (error) {
      console.error("AI daily report questions failed:", error);
    }
  });

  // كل ساعة: فحص الطلبات المتأخرة بالشحن (+3 أيام)
  cron.schedule("0 * * * *", async () => {
    try {
      await checkDelayedShippingOrders();
    } catch (error) {
      console.error("AI delayed orders check failed:", error);
    }
  });

  // 18:30 من السبت إلى الخميس: الملخص اليومي للمالك
  cron.schedule("30 18 * * 6,0,1,2,3,4", async () => {
    try {
      await sendOwnerDailySummary();
    } catch (error) {
      console.error("AI owner daily summary failed:", error);
    }
  });

  // 19:00 يومياً: توليد التقرير اليومي وحفظه في مساحة التقارير (/dashboard/ai-reports)
  // ملاحظة: على Vercel يُستدعى بدلاً من ذلك عبر Vercel Cron → /api/cron/ai-daily-report
  cron.schedule("0 19 * * *", async () => {
    try {
      await generateDailyAIReport();
    } catch (error) {
      console.error("AI daily report generation failed:", error);
    }
  });
}
