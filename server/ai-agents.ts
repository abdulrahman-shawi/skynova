"use server";

// إدارة الوكلاء الافتراضيين (AI Agents) — لمدير النظام فقط
// إنشاء حساب User + دور صلاحيات مخصص + سجل AIAssistant لكل وكيل

import { decrypt } from '@/lib/auth';
import { isAdmin } from '@/lib/utils';
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { cookies } from 'next/headers';

const DEFAULT_MODEL = "claude-haiku-4-5";

// كل مفاتيح الصلاحيات المتاحة (تطابق أعمدة نموذج Permission)
const PERMISSION_KEYS = [
    "viewProducts", "addProducts", "editProducts", "deleteProducts",
    "viewReports", "addReports", "editReports", "deleteReports",
    "viewOrders", "addOrders", "editOrders", "deleteOrders",
    "viewWarranty", "addWarranty", "editWarranty", "deleteWarranty",
    "viewCustomers", "addCustomers", "editCustomers", "deleteCustomers",
    "viewWholesaleCustomers", "addWholesaleCustomers", "editWholesaleCustomers", "deleteWholesaleCustomers",
    "viewEmployees", "addEmployees", "editEmployees", "deleteEmployees",
    "viewExpenses", "addExpenses", "editExpenses", "deleteExpenses",
    "viewCategories", "addCategories", "editCategories", "deleteCategories",
    "viewPermissions", "addPermissions", "editPermissions", "deletePermissions",
    "viewPages", "addPages", "editPages", "deletePages",
    "viewInvoices", "addInvoices", "editInvoices", "deleteInvoices",
    "viewMessages", "addMessages",
    "viewAnalytics",
    "accessSyria", "accessTurkey",
] as const;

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

// قائمة الوكلاء مع حساباتهم وصلاحياتهم — للأدمن فقط
export async function getAIAgents() {
    try {
        const currentUser = await getCurrentSessionUser();
        if (!isAdmin(currentUser)) {
            return { success: false, error: "هذه الصفحة لمدير النظام فقط" };
        }

        const agents = await prisma.aIAssistant.findMany({
            orderBy: { createdAt: 'desc' },
            include: {
                user: {
                    select: {
                        id: true,
                        username: true,
                        email: true,
                        avatar: true,
                        jobTitle: true,
                        accountType: true,
                        permission: true,
                        _count: { select: { chatMessages: true } },
                    },
                },
            },
        });

        return { success: true, data: serialize(agents) };
    } catch (error: any) {
        return { success: false, error: error?.message || "تعذر جلب الوكلاء" };
    }
}

// إنشاء وكيل جديد: User + Permission مخصص + AIAssistant — للأدمن فقط
export async function createAIAgent(input: {
    username: string;
    roleTitle: string;
    jobTitle?: string;
    systemPrompt: string;
    model?: string;
    isActive?: boolean;
    permissions?: Record<string, boolean>;
}) {
    try {
        const currentUser = await getCurrentSessionUser();
        if (!isAdmin(currentUser)) {
            return { success: false, error: "هذه الصفحة لمدير النظام فقط" };
        }

        const username = String(input.username || '').trim();
        const roleTitle = String(input.roleTitle || '').trim();
        const systemPrompt = String(input.systemPrompt || '').trim();

        if (!username || !roleTitle || !systemPrompt) {
            return { success: false, error: "الاسم والمسمى الوظيفي والتعليمات حقول مطلوبة" };
        }

        const existingName = await prisma.user.findFirst({
            where: { username },
            select: { id: true },
        });
        if (existingName) {
            return { success: false, error: "يوجد مستخدم بنفس الاسم — اختر اسماً مختلفاً" };
        }

        const email = `agent-${randomUUID()}@skynova.local`;
        const passwordHash = await bcrypt.hash(randomUUID(), 10); // الحساب لا يسجل دخول

        const permissionData: Record<string, boolean> = {};
        for (const key of PERMISSION_KEYS) {
            permissionData[key] = Boolean(input.permissions?.[key]);
        }

        const assistant = await prisma.$transaction(async (tx) => {
            const permission = await tx.permission.create({
                data: { roleName: `AI: ${username}`, ...permissionData },
            });

            const user = await tx.user.create({
                data: {
                    username,
                    email,
                    password: passwordHash,
                    accountType: 'STAFF',
                    jobTitle: String(input.jobTitle || '').trim() || `${roleTitle} (AI)`,
                    permissionId: permission.id,
                },
            });

            return tx.aIAssistant.create({
                data: {
                    userId: user.id,
                    displayName: username,
                    roleTitle,
                    systemPrompt,
                    model: String(input.model || '').trim() || DEFAULT_MODEL,
                    isActive: input.isActive ?? true,
                },
            });
        });

        return { success: true, data: serialize(assistant) };
    } catch (error: any) {
        console.error("Create AI Agent Error:", error);
        return { success: false, error: error?.message || "تعذر إنشاء الوكيل" };
    }
}

// تعديل إعدادات وكيل (التعليمات/النموذج/المسمى/التفعيل/الصلاحيات) — للأدمن فقط
export async function updateAIAgent(
    agentId: string,
    input: {
        roleTitle?: string;
        systemPrompt?: string;
        model?: string;
        isActive?: boolean;
        permissions?: Record<string, boolean>;
    }
) {
    try {
        const currentUser = await getCurrentSessionUser();
        if (!isAdmin(currentUser)) {
            return { success: false, error: "هذه الصفحة لمدير النظام فقط" };
        }

        const data: Record<string, any> = {};
        if (input.roleTitle !== undefined) data.roleTitle = String(input.roleTitle).trim();
        if (input.systemPrompt !== undefined) data.systemPrompt = String(input.systemPrompt).trim();
        if (input.model !== undefined) data.model = String(input.model).trim() || DEFAULT_MODEL;
        if (input.isActive !== undefined) data.isActive = Boolean(input.isActive);

        // undefined = لا تغيير في الصلاحيات؛ كائن = استبدال كامل لأعلام الصلاحيات
        const permissionData: Record<string, boolean> | null =
            input.permissions === undefined
                ? null
                : Object.fromEntries(PERMISSION_KEYS.map((key) => [key, Boolean(input.permissions?.[key])]));

        if (Object.keys(data).length === 0 && !permissionData) {
            return { success: false, error: "لا توجد تغييرات لحفظها" };
        }

        // حفظ الصلاحيات في دور مخصص بالوكيل — الأدوار المشتركة (مثل "AI Assistant" لدور seed)
        // لا تُعدّل أبداً حتى لا تتأثر وكلاء آخرون مرتبطون بالدور نفسه
        if (permissionData) {
            const assistant = await prisma.aIAssistant.findUnique({
                where: { id: String(agentId || '') },
                include: { user: { include: { permission: true } } },
            });
            if (!assistant?.user) {
                return { success: false, error: "الوكيل غير موجود" };
            }

            const dedicatedRoleName = `AI: ${assistant.user.username}`;
            const currentPermission = assistant.user.permission;

            await prisma.$transaction(async (tx) => {
                if (currentPermission && currentPermission.roleName === dedicatedRoleName) {
                    await tx.permission.update({
                        where: { id: currentPermission.id },
                        data: permissionData,
                    });
                } else {
                    const permission = await tx.permission.create({
                        data: { roleName: dedicatedRoleName, ...permissionData },
                    });
                    await tx.user.update({
                        where: { id: assistant.userId },
                        data: { permissionId: permission.id },
                    });
                }
            });
        }

        if (Object.keys(data).length > 0) {
            await prisma.aIAssistant.update({
                where: { id: String(agentId || '') },
                data,
            });
        }

        return { success: true };
    } catch (error: any) {
        return { success: false, error: error?.message || "تعذر تحديث الوكيل" };
    }
}
