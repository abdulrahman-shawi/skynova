// نقطة استدعاء Vercel Cron — توليد التقرير اليومي للوكيل
// الحماية: ترويسة Authorization: Bearer <CRON_SECRET> (يرسلها Vercel تلقائياً عند ضبط CRON_SECRET)
import { generateDailyAIReport } from "@/lib/ai-reports";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
    const secret = process.env.CRON_SECRET;
    const authHeader = request.headers.get("authorization");

    if (!secret || authHeader !== `Bearer ${secret}`) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const result = await generateDailyAIReport();
    return NextResponse.json(result, { status: result.success ? 200 : 500 });
}
