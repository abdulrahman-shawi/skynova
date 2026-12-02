"use client";

// مساحة تقارير الوكيل اليومية — يولّدها الوكيل (محمد) تلقائياً كل يوم
// عبر Vercel Cron (/api/cron/ai-daily-report) أو node-cron محلياً — لمدير النظام فقط

import { Button } from "@/components/ui/button";
import { useAuth } from "@/context/AuthContext";
import { generateAIReportNow, getAIReports } from "@/server/ai-reports";
import { Bot, FileBarChart, Loader2, RefreshCw } from "lucide-react";
import * as React from "react";
import toast from "react-hot-toast";

type AIReportItem = {
  id: string;
  title: string;
  content: string;
  reportDate: string;
  createdAt: string;
  assistant?: { displayName: string; roleTitle: string } | null;
};

function formatDate(value: string) {
  return new Date(value).toLocaleDateString("ar-EG", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

function formatTime(value: string) {
  return new Date(value).toLocaleTimeString("ar-EG", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function AIReportsPage() {
  const { user } = useAuth();
  const isAdminUser = user?.accountType === "ADMIN";

  const [loading, setLoading] = React.useState(true);
  const [generating, setGenerating] = React.useState(false);
  const [reports, setReports] = React.useState<AIReportItem[]>([]);

  const loadReports = React.useCallback(async () => {
    const res = await getAIReports();
    if (!res.success) {
      toast.error(String(res.error || "تعذر جلب التقارير"));
      setLoading(false);
      return;
    }
    setReports((Array.isArray(res.data) ? res.data : []) as AIReportItem[]);
    setLoading(false);
  }, []);

  React.useEffect(() => {
    if (isAdminUser) void loadReports();
  }, [isAdminUser, loadReports]);

  const handleGenerateNow = async () => {
    setGenerating(true);
    try {
      const res = await generateAIReportNow();
      if (!res.success) {
        throw new Error(String(res.error || "تعذر توليد التقرير"));
      }
      toast.success("تم توليد تقرير اليوم وحفظه");
      void loadReports();
    } catch (error: any) {
      toast.error(error?.message || "حدث خطأ أثناء التوليد");
    } finally {
      setGenerating(false);
    }
  };

  if (!isAdminUser) {
    return (
      <div className="p-4" dir="rtl">
        <h1 className="text-2xl font-bold text-gray-800 dark:text-white">تقارير الوكيل اليومية</h1>
        <p className="mt-4 text-sm text-slate-500">هذه الصفحة لمدير النظام فقط.</p>
      </div>
    );
  }

  return (
    <div className="p-4 space-y-6" dir="rtl">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-gray-800 dark:text-white flex items-center gap-2">
            <FileBarChart className="text-violet-600" />
            تقارير الوكيل اليومية
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            تقارير يولّدها الوكيل الافتراضي تلقائياً كل يوم من بيانات النظام الفعلية
          </p>
        </div>
        <Button
          className="bg-violet-600 hover:bg-violet-700 text-white"
          onClick={() => void handleGenerateNow()}
          disabled={generating}
        >
          {generating ? (
            <Loader2 size={16} className="ml-1 animate-spin" />
          ) : (
            <RefreshCw size={16} className="ml-1" />
          )}
          {generating ? "جاري التوليد..." : "توليد تقرير اليوم الآن"}
        </Button>
      </div>

      {loading ? (
        <div className="flex justify-center py-16 text-slate-400">
          <Loader2 className="animate-spin" size={28} />
        </div>
      ) : reports.length === 0 ? (
        <div className="text-center py-16 text-slate-400 border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
          <FileBarChart className="w-14 h-14 mx-auto mb-3 stroke-[1.2]" />
          <p className="font-bold">لا توجد تقارير بعد — اضغط «توليد تقرير اليوم الآن» لإنشاء أول تقرير</p>
        </div>
      ) : (
        <div className="space-y-4 max-w-3xl">
          {reports.map((report) => (
            <div
              key={report.id}
              className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 space-y-3"
            >
              <div className="flex items-start justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-violet-600 text-white flex items-center justify-center shrink-0">
                    <Bot size={18} />
                  </div>
                  <div>
                    <h3 className="font-black text-slate-800 dark:text-slate-100">{report.title}</h3>
                    <p className="text-xs text-slate-500">
                      {formatDate(report.reportDate)} — آخر توليد {formatTime(report.createdAt)}
                    </p>
                  </div>
                </div>
                {report.assistant && (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300 shrink-0">
                    {report.assistant.displayName} · AI
                  </span>
                )}
              </div>
              <p className="text-sm text-slate-700 dark:text-slate-300 whitespace-pre-wrap leading-7">
                {report.content}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
