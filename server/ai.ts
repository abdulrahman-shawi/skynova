"use server";

// الموظفون الافتراضيون (AI) — استدعاء Claude API من السيرفر فقط
// مفتاح ANTHROPIC_API_KEY يبقى في متغيرات البيئة ولا يصل للمتصفح إطلاقاً

import { decrypt } from '@/lib/auth';
import { sendPushToUsers } from '@/lib/push';
import { hasPermission, isAdmin } from '@/lib/utils';
import { prisma } from "@/lib/prisma";
import { cookies } from 'next/headers';

const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const MAX_HISTORY_MESSAGES = 20;
const MAX_REPLY_TOKENS = 1024;
const DEFAULT_MODEL = "claude-haiku-4-5";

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

function serialize(value: unknown): unknown {
    return JSON.parse(JSON.stringify(value));
}

async function callClaude(
    systemPrompt: string,
    model: string,
    messages: Array<{ role: "user" | "assistant"; content: string }>
): Promise<string> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
        throw new Error("ANTHROPIC_API_KEY غير مضبوط في متغيرات البيئة على السيرفر");
    }

    const response = await fetch(ANTHROPIC_API_URL, {
        method: "POST",
        headers: {
            "x-api-key": apiKey,
            "anthropic-version": ANTHROPIC_VERSION,
            "content-type": "application/json",
        },
        body: JSON.stringify({
            model: model || DEFAULT_MODEL,
            max_tokens: MAX_REPLY_TOKENS,
            system: systemPrompt,
            messages,
        }),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        throw new Error(`Claude API ${response.status}: ${errorText.slice(0, 200)}`);
    }

    const data = await response.json();
    const text = (Array.isArray(data?.content) ? data.content : [])
        .filter((block: any) => block?.type === "text")
        .map((block: any) => block.text)
        .join("\n")
        .trim();

    return text || "عذراً، لم أتمكن من صياغة رد مناسب. حاول مرة أخرى.";
}

// توليد رد الموظف الافتراضي في محادثة فردية — يستدعيه العميل بعد إرسال رسالة لحساب AI
export async function requestAIReply(conversationId: string) {
    try {
        const currentUser = await getCurrentSessionUser();
        if (!currentUser || !canViewMessages(currentUser)) {
            return { success: false, error: "لا تملك صلاحية استخدام مركز التواصل" };
        }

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
            (p) => p.user?.aiAssistant && p.user.aiAssistant.isActive
        );
        if (!aiParticipant) {
            return { success: false, error: "لا يوجد موظف افتراضي في هذه المحادثة" };
        }

        const assistant = aiParticipant.user.aiAssistant!;
        const aiUserId = aiParticipant.userId;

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

        const claudeMessages: Array<{ role: "user" | "assistant"; content: string }> = historyDesc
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

        // يجب أن تبدأ المحادثة برسالة user
        while (claudeMessages.length > 0 && claudeMessages[0].role === "assistant") {
            claudeMessages.shift();
        }
        if (claudeMessages.length === 0) {
            return { success: true, data: null, skipped: true };
        }

        const replyText = await callClaude(
            assistant.systemPrompt,
            assistant.model || process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
            claudeMessages
        );

        const [message] = await prisma.$transaction([
            prisma.chatMessage.create({
                data: {
                    conversationId: conversation.id,
                    senderId: aiUserId,
                    type: "TEXT",
                    content: replyText,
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
        return { success: false, error: error?.message || "تعذر الحصول على رد من الموظف الافتراضي" };
    }
}
