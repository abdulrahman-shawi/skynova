"use server";

// مساحة تقارير الوكيل اليومية — عرض التقارير وتوليد تقرير فوري (لمدير النظام فقط)

import { decrypt } from '@/lib/auth';
import { generateDailyAIReport } from '@/lib/ai-reports';
import { isAdmin } from '@/lib/utils';
import { prisma } from "@/lib/prisma";
import { cookies } from 'next/headers';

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

function serialize(value: unknown): unknown {
    return JSON.parse(JSON.stringify(value));
}

// آخر التقارير اليومية — للأدمن فقط
export async function getAIReports(limit = 30) {
    try {
        const currentUser = await getCurrentSessionUser();
        if (!isAdmin(currentUser)) {
            return { success: false, error: "هذه الصفحة لمدير النظام فقط" };
        }

        const reports = await prisma.aIReport.findMany({
            orderBy: { reportDate: 'desc' },
            take: Math.min(Math.max(Number(limit) || 30, 1), 100),
            include: {
                assistant: { select: { displayName: true, roleTitle: true } },
            },
        });

        return { success: true, data: serialize(reports) };
    } catch (error: any) {
        return { success: false, error: error?.message || "تعذر جلب التقارير" };
    }
}

// توليد تقرير اليوم فوراً (يعيد توليد تقرير اليوم إن وُجد) — للأدمن فقط
export async function generateAIReportNow() {
    try {
        const currentUser = await getCurrentSessionUser();
        if (!isAdmin(currentUser)) {
            return { success: false, error: "هذه الصفحة لمدير النظام فقط" };
        }

        const result = await generateDailyAIReport();
        if (!result.success) {
            return { success: false, error: result.error || "تعذر توليد التقرير" };
        }

        return { success: true };
    } catch (error: any) {
        return { success: false, error: error?.message || "تعذر توليد التقرير" };
    }
}
