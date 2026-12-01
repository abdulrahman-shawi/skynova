"use client";

// صفحة إدارة الوكلاء الافتراضيين (AI Agents) — لمدير النظام فقط
// إنشاء وكيل = حساب مستخدم + دور صلاحيات مخصص + شخصية Claude

import { AppModal } from "@/components/ui/app-modal";
import { Button } from "@/components/ui/button";
import { FormInput } from "@/components/ui/form-input";
import { FormSelect } from "@/components/ui/select-form";
import { useAuth } from "@/context/AuthContext";
import { createAIAgent, getAIAgents, updateAIAgent } from "@/server/ai-agents";
import { Bot, Loader2, Pencil, Plus, Power } from "lucide-react";
import * as React from "react";
import toast from "react-hot-toast";

const MODEL_OPTIONS = [
  { value: "claude-haiku-4-5", label: "Claude Haiku 4.5 — سريع واقتصادي (موصى به)" },
  { value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6 — متوازن" },
  { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 — الأحدث والأدق" },
  { value: "claude-opus-4-8", label: "Claude Opus 4.8 — قوي" },
  { value: "claude-opus-5-5", label: "Claude Opus 5.5 — الأقوى (أعلى تكلفة)" },
];

const PERMISSION_GROUPS = [
  { title: "المنتجات", suffix: "Products" },
  { title: "الطلبات", suffix: "Orders" },
  { title: "العملاء", suffix: "Customers" },
  { title: "عملاء الجملة", suffix: "WholesaleCustomers" },
  { title: "الكفالة", suffix: "Warranty" },
  { title: "الموظفون", suffix: "Employees" },
  { title: "المصاريف", suffix: "Expenses" },
  { title: "الأقسام", suffix: "Categories" },
  { title: "فواتير الشراء", suffix: "Invoices" },
  { title: "التقارير", suffix: "Reports" },
  { title: "الصفحات", suffix: "Pages" },
  { title: "الصلاحيات", suffix: "Permissions" },
];

const ACTIONS = [
  { id: "view", label: "عرض" },
  { id: "add", label: "إضافة" },
  { id: "edit", label: "تعديل" },
  { id: "delete", label: "حذف" },
];

const SINGLE_PERMISSIONS = [
  { key: "viewMessages", label: "التواصل الداخلي (دخول)" },
  { key: "addMessages", label: "التواصل الداخلي (إرسال)" },
  { key: "viewAnalytics", label: "التحليلات" },
  { key: "accessSyria", label: "مستودعات سوريا" },
  { key: "accessTurkey", label: "مستودعات تركيا" },
];

const ALL_PERMISSION_KEYS = [
  ...PERMISSION_GROUPS.flatMap((group) => ACTIONS.map((action) => `${action.id}${group.suffix}`)),
  ...SINGLE_PERMISSIONS.map((single) => single.key),
];

// خريطة صلاحيات كاملة بقيمة واحدة (لأزرار تحديد الكل / إلغاء الكل)
function buildAllPermissions(value: boolean): Record<string, boolean> {
  return Object.fromEntries(ALL_PERMISSION_KEYS.map((key) => [key, value]));
}

// استخراج أعلام الصلاحيات من سجل Permission الخاص بالوكيل (يُهيأ بها نموذج التعديل)
function extractPermissions(permission: any): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const key of ALL_PERMISSION_KEYS) {
    next[key] = Boolean(permission?.[key]);
  }
  return next;
}

// مصفوفة الصلاحيات المشتركة بين نافذتي الإنشاء والتعديل
function PermissionMatrix({
  permissions,
  onToggle,
  onSetAll,
}: {
  permissions: Record<string, boolean>;
  onToggle: (key: string) => void;
  onSetAll: (value: boolean) => void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <label className="text-sm font-medium text-slate-700 dark:text-slate-200">صلاحيات الوكيل</label>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => onSetAll(true)}
            className="text-xs font-bold text-violet-600 hover:underline"
          >
            تحديد الكل
          </button>
          <button
            type="button"
            onClick={() => onSetAll(false)}
            className="text-xs font-bold text-slate-400 hover:underline"
          >
            إلغاء الكل
          </button>
        </div>
      </div>
      <div className="space-y-3">
        {PERMISSION_GROUPS.map((group) => (
          <div key={group.suffix} className="border border-slate-100 dark:border-slate-800 rounded-xl p-3">
            <p className="text-xs font-black text-slate-600 dark:text-slate-300 mb-2">{group.title}</p>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {ACTIONS.map((action) => {
                const key = `${action.id}${group.suffix}`;
                const active = Boolean(permissions?.[key]);
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => onToggle(key)}
                    className={`px-3 py-2 rounded-lg border text-xs font-bold transition-all ${
                      active
                        ? "bg-violet-50 border-violet-500 text-violet-700 dark:bg-violet-900/20 dark:text-violet-300"
                        : "border-slate-200 dark:border-slate-700 text-slate-400 hover:border-slate-300"
                    }`}
                  >
                    {action.label}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
        <div className="border border-slate-100 dark:border-slate-800 rounded-xl p-3">
          <p className="text-xs font-black text-slate-600 dark:text-slate-300 mb-2">صلاحيات عامة</p>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            {SINGLE_PERMISSIONS.map((single) => {
              const active = Boolean(permissions?.[single.key]);
              return (
                <button
                  key={single.key}
                  type="button"
                  onClick={() => onToggle(single.key)}
                  className={`px-3 py-2 rounded-lg border text-xs font-bold transition-all ${
                    active
                      ? "bg-violet-50 border-violet-500 text-violet-700 dark:bg-violet-900/20 dark:text-violet-300"
                      : "border-slate-200 dark:border-slate-700 text-slate-400 hover:border-slate-300"
                  }`}
                >
                  {single.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

const emptyForm = {
  username: "",
  roleTitle: "",
  jobTitle: "",
  model: "claude-haiku-4-5",
  systemPrompt: "",
  isActive: true,
  permissions: {} as Record<string, boolean>,
};

export default function AIAgentsPage() {
  const { user } = useAuth();
  const isAdminUser = user?.accountType === "ADMIN";

  const [loading, setLoading] = React.useState(true);
  const [agents, setAgents] = React.useState<any[]>([]);
  const [isCreateOpen, setIsCreateOpen] = React.useState(false);
  const [editingAgent, setEditingAgent] = React.useState<any | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [form, setForm] = React.useState<any>({ ...emptyForm });

  const loadAgents = React.useCallback(async () => {
    const res = await getAIAgents();
    if (!res.success) {
      toast.error(String(res.error || "تعذر جلب الوكلاء"));
      setLoading(false);
      return;
    }
    setAgents(Array.isArray(res.data) ? res.data : []);
    setLoading(false);
  }, []);

  React.useEffect(() => {
    if (isAdminUser) void loadAgents();
  }, [isAdminUser, loadAgents]);

  const togglePermission = (key: string) => {
    setForm((prev: any) => ({
      ...prev,
      permissions: { ...prev.permissions, [key]: !prev.permissions?.[key] },
    }));
  };

  const toggleEditingPermission = (key: string) => {
    setEditingAgent((prev: any) => ({
      ...prev,
      permissions: { ...prev.permissions, [key]: !prev.permissions?.[key] },
    }));
  };

  const setAllPermissions = (value: boolean) => {
    setForm((prev: any) => ({ ...prev, permissions: buildAllPermissions(value) }));
  };

  const setAllEditingPermissions = (value: boolean) => {
    setEditingAgent((prev: any) => ({ ...prev, permissions: buildAllPermissions(value) }));
  };

  const handleCreate = async () => {
    setSaving(true);
    try {
      const res = await createAIAgent(form);
      if (!res.success) {
        throw new Error(String(res.error || "تعذر إنشاء الوكيل"));
      }
      toast.success("تم إنشاء الوكيل بنجاح — أصبح متاحاً في مركز التواصل");
      setIsCreateOpen(false);
      setForm({ ...emptyForm });
      void loadAgents();
    } catch (error: any) {
      toast.error(error?.message || "حدث خطأ أثناء الإنشاء");
    } finally {
      setSaving(false);
    }
  };

  const handleUpdate = async () => {
    if (!editingAgent) return;
    setSaving(true);
    try {
      const res = await updateAIAgent(editingAgent.id, {
        roleTitle: editingAgent.roleTitle,
        systemPrompt: editingAgent.systemPrompt,
        model: editingAgent.model,
        isActive: editingAgent.isActive,
        permissions: editingAgent.permissions,
      });
      if (!res.success) {
        throw new Error(String(res.error || "تعذر التحديث"));
      }
      toast.success("تم تحديث الوكيل");
      setEditingAgent(null);
      void loadAgents();
    } catch (error: any) {
      toast.error(error?.message || "حدث خطأ أثناء التحديث");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (agent: any) => {
    const res = await updateAIAgent(agent.id, { isActive: !agent.isActive });
    if (res.success) {
      toast.success(agent.isActive ? "تم إيقاف الوكيل" : "تم تفعيل الوكيل");
      void loadAgents();
    } else {
      toast.error(String(res.error || "تعذر التحديث"));
    }
  };

  if (!isAdminUser) {
    return (
      <div className="p-4" dir="rtl">
        <h1 className="text-2xl font-bold text-gray-800 dark:text-white">الوكلاء الافتراضيون</h1>
        <p className="mt-4 text-sm text-slate-500">هذه الصفحة لمدير النظام فقط.</p>
      </div>
    );
  }

  return (
    <div className="p-4 space-y-6" dir="rtl">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-gray-800 dark:text-white flex items-center gap-2">
            <Bot className="text-violet-600" />
            الوكلاء الافتراضيون (AI)
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            إنشاء موظفين افتراضيين يعملون بالذكاء الاصطناعي ويردون على الموظفين في مركز التواصل
          </p>
        </div>
        <Button
          className="bg-violet-600 hover:bg-violet-700 text-white"
          onClick={() => {
            setForm({ ...emptyForm });
            setIsCreateOpen(true);
          }}
        >
          <Plus size={16} className="ml-1" />
          وكيل جديد
        </Button>
      </div>

      {loading ? (
        <div className="flex justify-center py-16 text-slate-400">
          <Loader2 className="animate-spin" size={28} />
        </div>
      ) : agents.length === 0 ? (
        <div className="text-center py-16 text-slate-400 border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
          <Bot className="w-14 h-14 mx-auto mb-3 stroke-[1.2]" />
          <p className="font-bold">لا يوجد وكلاء بعد — أنشئ أول وكيل افتراضي</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {agents.map((agent) => (
            <div
              key={agent.id}
              className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-3">
                  <div className="w-11 h-11 rounded-full bg-violet-600 text-white flex items-center justify-center font-black text-lg">
                    {(agent.displayName || "؟").charAt(0)}
                  </div>
                  <div>
                    <h3 className="font-black text-slate-800 dark:text-slate-100 flex items-center gap-2">
                      {agent.displayName}
                      <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-black bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300">
                        AI
                      </span>
                    </h3>
                    <p className="text-xs text-slate-500">{agent.roleTitle}</p>
                  </div>
                </div>
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold ${
                    agent.isActive
                      ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                      : "bg-slate-100 text-slate-500 dark:bg-slate-800"
                  }`}
                >
                  {agent.isActive ? "مفعّل" : "متوقف"}
                </span>
              </div>

              <div className="text-xs text-slate-500 space-y-1">
                <p>
                  النموذج: <span className="font-bold text-slate-700 dark:text-slate-300">{agent.model}</span>
                </p>
                <p>
                  الرسائل المرسلة:{" "}
                  <span className="font-bold text-slate-700 dark:text-slate-300">{agent.user?._count?.chatMessages || 0}</span>
                </p>
                <p className="line-clamp-2 text-slate-400">{agent.systemPrompt}</p>
              </div>

              <div className="flex gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setEditingAgent({ ...agent, permissions: extractPermissions(agent.user?.permission) })}
                >
                  <Pencil size={14} className="ml-1" />
                  تعديل
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleToggleActive(agent)}
                  className={agent.isActive ? "text-red-500" : "text-emerald-600"}
                >
                  <Power size={14} className="ml-1" />
                  {agent.isActive ? "إيقاف" : "تفعيل"}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* نافذة إنشاء وكيل */}
      <AppModal title="وكيل افتراضي جديد" isOpen={isCreateOpen} onClose={() => setIsCreateOpen(false)} size="full">
        <div className="p-2 space-y-5 max-h-[75vh] overflow-y-auto">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <FormInput
              label="اسم الوكيل *"
              value={form.username}
              onChange={(e: any) => setForm((p: any) => ({ ...p, username: e.target.value }))}
              placeholder="مثال: سارة"
            />
            <FormInput
              label="المسمى الوظيفي *"
              value={form.roleTitle}
              onChange={(e: any) => setForm((p: any) => ({ ...p, roleTitle: e.target.value }))}
              placeholder="مثال: خدمة العملاء"
            />
            <FormInput
              label="المسمى الظاهر في الملف (اختياري)"
              value={form.jobTitle}
              onChange={(e: any) => setForm((p: any) => ({ ...p, jobTitle: e.target.value }))}
              placeholder="مثال: موظفة خدمة العملاء (AI)"
            />
            <FormSelect
              label="نموذج الذكاء الاصطناعي"
              options={MODEL_OPTIONS}
              value={form.model}
              onChange={(e: any) => setForm((p: any) => ({ ...p, model: e.target.value }))}
            />
          </div>

          <div>
            <label className="text-sm font-medium text-slate-700 dark:text-slate-200 block mb-2">
              تعليمات الوكيل (System Prompt) *
            </label>
            <textarea
              value={form.systemPrompt}
              onChange={(e) => setForm((p: any) => ({ ...p, systemPrompt: e.target.value }))}
              rows={8}
              placeholder="اكتب شخصية الوكيل واختصاصه وقواعد عمله... مثال: أنت سارة، موظفة خدمة العملاء في SKYNOVA..."
              className="w-full border rounded-xl p-3 bg-white dark:bg-slate-950 dark:border-slate-800 dark:text-slate-200 text-sm outline-none focus:ring-2 focus:ring-violet-500"
            />
          </div>

          <PermissionMatrix permissions={form.permissions} onToggle={togglePermission} onSetAll={setAllPermissions} />

          <div className="flex justify-end gap-2 border-t pt-4 dark:border-slate-800">
            <Button
              className="bg-violet-600 hover:bg-violet-700 text-white px-8"
              onClick={() => void handleCreate()}
              disabled={saving}
            >
              {saving ? "جاري الإنشاء..." : "إنشاء الوكيل"}
            </Button>
            <Button variant="outline" onClick={() => setIsCreateOpen(false)}>
              إلغاء
            </Button>
          </div>
        </div>
      </AppModal>

      {/* نافذة تعديل وكيل */}
      <AppModal
        title={`تعديل ${editingAgent?.displayName || ""}`}
        isOpen={Boolean(editingAgent)}
        onClose={() => setEditingAgent(null)}
        size="full"
      >
        {editingAgent && (
          <div className="p-2 space-y-4 max-h-[75vh] overflow-y-auto">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <FormInput
                label="المسمى الوظيفي"
                value={editingAgent.roleTitle}
                onChange={(e: any) => setEditingAgent((p: any) => ({ ...p, roleTitle: e.target.value }))}
              />
              <FormSelect
                label="النموذج"
                options={MODEL_OPTIONS}
                value={editingAgent.model}
                onChange={(e: any) => setEditingAgent((p: any) => ({ ...p, model: e.target.value }))}
              />
            </div>
            <div>
              <label className="text-sm font-medium text-slate-700 dark:text-slate-200 block mb-2">
                التعليمات (System Prompt)
              </label>
              <textarea
                value={editingAgent.systemPrompt}
                onChange={(e) => setEditingAgent((p: any) => ({ ...p, systemPrompt: e.target.value }))}
                rows={10}
                className="w-full border rounded-xl p-3 bg-white dark:bg-slate-950 dark:border-slate-800 dark:text-slate-200 text-sm outline-none focus:ring-2 focus:ring-violet-500"
              />
            </div>
            <PermissionMatrix
              permissions={editingAgent.permissions}
              onToggle={toggleEditingPermission}
              onSetAll={setAllEditingPermissions}
            />
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={Boolean(editingAgent.isActive)}
                onChange={(e) => setEditingAgent((p: any) => ({ ...p, isActive: e.target.checked }))}
                className="h-4 w-4 accent-violet-600"
              />
              <span className="text-sm font-medium text-slate-700 dark:text-slate-200">الوكيل مفعّل (يرد على الرسائل)</span>
            </label>
            <div className="flex justify-end gap-2 border-t pt-4 dark:border-slate-800">
              <Button
                className="bg-violet-600 hover:bg-violet-700 text-white px-8"
                onClick={() => void handleUpdate()}
                disabled={saving}
              >
                {saving ? "جاري الحفظ..." : "حفظ التعديلات"}
              </Button>
              <Button variant="outline" onClick={() => setEditingAgent(null)}>
                إلغاء
              </Button>
            </div>
          </div>
        )}
      </AppModal>
    </div>
  );
}
