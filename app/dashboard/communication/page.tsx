"use client";

// مركز التواصل الداخلي — Communication Hub
// محادثات فردية ومجموعات بين الموظفين مع دعم النصوص والصور والملفات والإشعارات الفورية

import { AppModal } from "@/components/ui/app-modal";
import { Button } from "@/components/ui/button";
import { FormInput } from "@/components/ui/form-input";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { useAuth } from "@/context/AuthContext";
import { hasPermission } from "@/lib/utils";
import {
  createGroupConversation,
  deletePushSubscription,
  getChatBootstrap,
  getChatMessages,
  getOrCreateDirectConversation,
  markConversationRead,
  savePushSubscription,
  sendChatMessage,
  uploadChatAttachment,
} from "@/server/chat";
import { requestAIReply } from "@/server/ai";
import {
  Bell,
  BellOff,
  ChevronRight,
  Download,
  FileText,
  Image as ImageIcon,
  Loader2,
  MessagesSquare,
  Paperclip,
  Plus,
  Search,
  Send,
  Users,
  X,
} from "lucide-react";
import * as React from "react";
import toast from "react-hot-toast";

const POLL_INTERVAL_MS = 5000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

type Conversation = {
  id: string;
  type: string;
  title: string;
  subtitle: string;
  isGroup: boolean;
  memberCount: number;
  unreadCount: number;
  lastMessageAt: string;
  peer?: { avatar?: string | null } | null;
  peerIsAI?: boolean;
  lastMessage?: {
    type: string;
    content: string;
    fileName: string | null;
    senderName: string;
    createdAt: string;
  } | null;
};

type ChatMessageItem = {
  id: string;
  type: string;
  content: string;
  fileUrl: string | null;
  fileName: string | null;
  fileSize: number | null;
  mimeType: string | null;
  createdAt: string;
  sender?: { id: string; username: string; avatar: string | null; jobTitle: string | null } | null;
};

function formatMessageTime(value: string | Date | undefined) {
  if (!value) return "";
  return new Date(value).toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" });
}

function formatLastMessageAt(value: string | Date | undefined) {
  if (!value) return "";
  const date = new Date(value);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return formatMessageTime(date);
  return date.toLocaleDateString("ar-EG", { day: "numeric", month: "short" });
}

function formatFileSize(bytes: number | null | undefined) {
  const size = Number(bytes || 0);
  if (!size) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function previewText(message: Conversation["lastMessage"]) {
  if (!message) return "لا توجد رسائل بعد";
  if (message.type === "IMAGE") return "صورة";
  if (message.type === "FILE") return `ملف: ${message.fileName || ""}`;
  return message.content || "";
}

function Avatar({ name, url, size = "md" }: { name: string; url?: string | null; size?: "sm" | "md" }) {
  const classes = size === "sm" ? "w-7 h-7 text-xs" : "w-10 h-10 text-sm";
  if (url) {
    return <img src={url} alt={name} className={`${classes} rounded-full object-cover border border-slate-200 dark:border-slate-700`} />;
  }
  return (
    <div className={`${classes} rounded-full bg-blue-600 text-white flex items-center justify-center font-bold`}>
      {(name || "؟").trim().charAt(0)}
    </div>
  );
}

const VAPID_PUBLIC_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || "";

function urlBase64ToUint8Array(base64String: string) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

async function subscribePushNotifications() {
  if (!VAPID_PUBLIC_KEY) return;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window)) return;
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  subscription =
    subscription ||
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY) as any,
    }));
  const json = subscription.toJSON();
  if (json.endpoint && json.keys?.p256dh && json.keys?.auth) {
    await savePushSubscription({
      endpoint: json.endpoint,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    });
  }
}

async function unsubscribePushNotifications() {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await deletePushSubscription(subscription.endpoint);
    await subscription.unsubscribe();
  }
}

export default function CommunicationHubPage() {
  const { user } = useAuth();
  const canView = Boolean(user && (user.accountType === "ADMIN" || hasPermission(user, "viewMessages")));

  const [loading, setLoading] = React.useState(true);
  const [me, setMe] = React.useState<{ id: string; username: string; avatar: string | null } | null>(null);
  const [canSend, setCanSend] = React.useState(false);
  const [canCreateGroup, setCanCreateGroup] = React.useState(false);
  const [conversations, setConversations] = React.useState<Conversation[]>([]);
  const [contacts, setContacts] = React.useState<any[]>([]);

  const [activeId, setActiveId] = React.useState<string | null>(null);
  const [messages, setMessages] = React.useState<ChatMessageItem[]>([]);
  const [loadingMessages, setLoadingMessages] = React.useState(false);
  const [messageSearch, setMessageSearch] = React.useState("");
  const [listSearch, setListSearch] = React.useState("");

  const [draft, setDraft] = React.useState("");
  const [pendingFile, setPendingFile] = React.useState<File | null>(null);
  const [sending, setSending] = React.useState(false);
  const [aiTyping, setAiTyping] = React.useState(false);

  const [isDirectOpen, setIsDirectOpen] = React.useState(false);
  const [directTarget, setDirectTarget] = React.useState<string>("");
  const [isGroupOpen, setIsGroupOpen] = React.useState(false);
  const [groupName, setGroupName] = React.useState("");
  const [groupDepartment, setGroupDepartment] = React.useState("");
  const [groupMembers, setGroupMembers] = React.useState<string[]>([]);

  const messagesEndRef = React.useRef<HTMLDivElement | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const activeIdRef = React.useRef<string | null>(null);
  activeIdRef.current = activeId;
  const messagesRef = React.useRef<ChatMessageItem[]>([]);
  messagesRef.current = messages;
  const conversationsRef = React.useRef<Conversation[]>([]);
  conversationsRef.current = conversations;
  const prevUnreadRef = React.useRef<Map<string, number> | null>(null);
  const openConversationRef = React.useRef<(conversationId: string, search?: string) => void>(() => {});

  const [alertsEnabled, setAlertsEnabled] = React.useState(() => {
    try {
      return localStorage.getItem("skynova_chat_alerts") !== "off";
    } catch {
      return true;
    }
  });

  const audioCtxRef = React.useRef<AudioContext | null>(null);

  const getAudioContext = React.useCallback(() => {
    const AudioCtor = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtor) return null;
    if (!audioCtxRef.current) {
      audioCtxRef.current = new AudioCtor();
    }
    if (audioCtxRef.current.state === "suspended") {
      void audioCtxRef.current.resume().catch(() => {});
    }
    return audioCtxRef.current;
  }, []);

  // فتح قفل الصوت عند أول تفاعل مع الصفحة (iOS/Safari يشترطان لمسة المستخدم)
  React.useEffect(() => {
    const unlock = () => {
      const ctx = getAudioContext();
      if (ctx && ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }
    };
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    window.addEventListener("touchstart", unlock);
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
      window.removeEventListener("touchstart", unlock);
    };
  }, [getAudioContext]);

  // صوت تنبيه قصير عند وصول رسالة (WebAudio — بدون ملفات خارجية) + اهتزاز على الجوال
  const playMessageSound = React.useCallback(() => {
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      try {
        navigator.vibrate?.(120);
      } catch {
        // الاهتزاز غير مدعوم على iOS
      }
      const startAt = ctx.currentTime + 0.02;
      [880, 1174.66].forEach((freq, index) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        osc.connect(gain);
        gain.connect(ctx.destination);
        const t0 = startAt + index * 0.12;
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(0.2, t0 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.35);
        osc.start(t0);
        osc.stop(t0 + 0.4);
      });
    } catch {
      // تجاهل — بعض المتصفحات تحظر الصوت قبل تفاعل المستخدم
    }
  }, [getAudioContext]);

  const showMessageNotification = React.useCallback(
    (conversationId: string, lastMessage: any) => {
      if (!alertsEnabled) return;
      if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
      try {
        const conversation = conversationsRef.current.find((c) => c.id === conversationId);
        const title = conversation?.title || lastMessage?.senderName || "رسالة جديدة";
        const preview =
          lastMessage?.type === "IMAGE"
            ? "صورة"
            : lastMessage?.type === "FILE"
              ? `ملف: ${lastMessage.fileName || ""}`
              : lastMessage?.content || "رسالة جديدة";
        const notif = new Notification(title, {
          body: `${lastMessage?.senderName ? `${lastMessage.senderName}: ` : ""}${preview}`.slice(0, 150),
          icon: conversation?.peer?.avatar || "/skynova-dark.png",
          tag: conversationId,
        });
        notif.onclick = () => {
          window.focus();
          void openConversationRef.current(conversationId);
        };
      } catch {
        // تجاهل أخطاء الإشعارات
      }
    },
    [alertsEnabled]
  );

  // طلب إذن الإشعارات تلقائياً عند فتح الصفحة
  React.useEffect(() => {
    try {
      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        void Notification.requestPermission();
      }
    } catch {
      // تجاهل
    }
  }, []);

  const loadBootstrap = React.useCallback(async () => {
    const res = await getChatBootstrap();
    if (!res.success) {
      toast.error(String(res.error || "فشل تحميل مركز التواصل"));
      setLoading(false);
      return;
    }
    const data = res.data as any;
    setMe(data.me || null);
    setCanSend(Boolean(data.canSend));
    setCanCreateGroup(Boolean(data.canCreateGroup));
    setContacts(Array.isArray(data.contacts) ? data.contacts : []);
    setConversations(Array.isArray(data.conversations) ? data.conversations : []);
    setLoading(false);
  }, []);

  React.useEffect(() => {
    if (!canView) return;
    let cancelled = false;
    void loadBootstrap().then(() => {
      if (cancelled) return;
      // فتح محادثة محددة عبر الرابط (?chat=) — يُستخدم من إشعار Push
      try {
        const chatId = new URLSearchParams(window.location.search).get("chat");
        if (chatId) void openConversationRef.current(chatId);
      } catch {
        // تجاهل
      }
    });
    return () => {
      cancelled = true;
    };
  }, [canView, loadBootstrap]);

  const openConversation = React.useCallback(async (conversationId: string, search: string = "") => {
    setActiveId(conversationId);
    setLoadingMessages(true);
    setMessageSearch(search);
    const res = await getChatMessages(conversationId, search || undefined);
    if (!res.success) {
      toast.error(String(res.error || "تعذر تحميل الرسائل"));
      setLoadingMessages(false);
      return;
    }
    setMessages((Array.isArray(res.data) ? res.data : []) as ChatMessageItem[]);
    setLoadingMessages(false);
    await markConversationRead(conversationId);
    setConversations((prev) =>
      prev.map((c) => (c.id === conversationId ? { ...c, unreadCount: 0 } : c))
    );
  }, []);
  openConversationRef.current = openConversation;

  React.useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loadingMessages, aiTyping]);

  // استطلاع الإشعارات الفورية
  React.useEffect(() => {
    if (!canView) return;
    let cancelled = false;

    const poll = async () => {
      try {
        const res = await fetch("/api/chat/poll", { cache: "no-store" });
        const payload = await res.json();
        if (cancelled || !payload?.success || !payload?.data) return;

        const snapshot = payload.data;
        const byId = new Map<string, any>((snapshot.conversations || []).map((c: any) => [c.id, c]));

        setConversations((prev) => {
          // محادثة جديدة أنشأها شخص آخر معي → إعادة تحميل كامل
          const unknown = (snapshot.conversations || []).find((c: any) => !prev.some((p) => p.id === c.id));
          if (unknown) {
            void loadBootstrap();
            return prev;
          }
          const next = prev.map((c) => {
            const s = byId.get(c.id);
            if (!s) return c;
            const isActive = activeIdRef.current === c.id;
            return {
              ...c,
              unreadCount: isActive ? 0 : s.unread,
              lastMessageAt: s.lastMessageAt || c.lastMessageAt,
              lastMessage: s.lastMessage || c.lastMessage,
            };
          });
          next.sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());
          return next;
        });

        // تحديث تلقائي لرسائل المحادثة المفتوحة عند وصول رسالة جديدة
        const active = activeIdRef.current;
        if (active) {
          const s = byId.get(active);
          const latestLocal = messagesRef.current[messagesRef.current.length - 1];
          const remoteTime = s?.lastMessage?.createdAt ? new Date(s.lastMessage.createdAt).getTime() : 0;
          const localTime = latestLocal ? new Date(latestLocal.createdAt).getTime() : 0;
          if (s && s.unread > 0 && remoteTime > localTime) {
            const msgRes = await getChatMessages(active);
            if (msgRes.success && !cancelled) {
              setMessages((Array.isArray(msgRes.data) ? msgRes.data : []) as ChatMessageItem[]);
              await markConversationRead(active);
            }
          }
        }

        // كشف الرسائل الواردة الجديدة → صوت + إشعار متصفح
        const currentUnread = new Map<string, number>();
        for (const c of snapshot.conversations || []) currentUnread.set(c.id, Number(c.unread || 0));
        const prevUnread = prevUnreadRef.current;
        if (prevUnread) {
          const fresh = (snapshot.conversations || []).filter(
            (c: any) =>
              Number(c.unread || 0) > (prevUnread.get(c.id) ?? 0) &&
              c.id !== activeIdRef.current &&
              c.lastMessage
          );
          if (fresh.length > 0) {
            playMessageSound();
            fresh.slice(0, 3).forEach((c: any) => showMessageNotification(c.id, c.lastMessage));
          }
        }
        prevUnreadRef.current = currentUnread;

        document.title = snapshot.unreadTotal > 0 ? `(${snapshot.unreadTotal}) SKYNOVA CRM` : "SKYNOVA CRM";
      } catch {
        // تجاهل أخطاء الشبكة المؤقتة
      }
    };

    const interval = setInterval(poll, POLL_INTERVAL_MS);
    const handleVisibilityChange = () => {
      if (!document.hidden) void poll();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [canView, loadBootstrap, playMessageSound, showMessageNotification]);

  const handleToggleAlerts = () => {
    if (typeof Notification === "undefined") {
      toast.error("المتصفح لا يدعم الإشعارات");
      return;
    }
    if (Notification.permission === "denied") {
      toast.error("الإشعارات محظورة من إعدادات المتصفح — فعّلها يدوياً من إعدادات الموقع");
      return;
    }

    const persist = (value: boolean) => {
      try {
        localStorage.setItem("skynova_chat_alerts", value ? "on" : "off");
      } catch {
        // تجاهل
      }
    };

    const enable = () => {
      setAlertsEnabled(true);
      persist(true);
      void subscribePushNotifications().catch(() => {
        toast.error("تعذر تفعيل إشعارات Push — على iPhone يجب تثبيت الموقع كتطبيق على الشاشة الرئيسية");
      });
      toast.success("تم تفعيل تنبيهات الرسائل (داخل الصفحة وخارجها)");
    };

    const disable = () => {
      setAlertsEnabled(false);
      persist(false);
      void unsubscribePushNotifications().catch(() => {});
      toast.success("تم إيقاف التنبيهات");
    };

    if (Notification.permission === "default") {
      void Notification.requestPermission().then((result) => {
        if (result === "granted") {
          enable();
        } else {
          toast.error("تم رفض إذن الإشعارات");
        }
      });
      return;
    }

    if (alertsEnabled) {
      disable();
    } else {
      enable();
    }
  };

  const handleSend = async () => {
    if (!activeId || sending) return;
    const text = draft.trim();
    if (!text && !pendingFile) return;

    setSending(true);
    try {
      let attachment: { url: string; fileName: string; fileSize: number; mimeType: string } | null = null;

      if (pendingFile) {
        const formData = new FormData();
        formData.append("file", pendingFile);
        const uploadRes = await uploadChatAttachment(formData);
        if (!uploadRes.success || !uploadRes.data) {
          throw new Error(String(uploadRes.error || "فشل رفع الملف"));
        }
        attachment = uploadRes.data as any;
      }

      const res = await sendChatMessage(activeId, text, attachment);
      if (!res.success) {
        throw new Error(String(res.error || "فشل إرسال الرسالة"));
      }

      const sentMessage = res.data as ChatMessageItem;
      setMessages((prev) => {
        if (prev.some((m) => m.id === sentMessage.id)) return prev;
        return [...prev, sentMessage];
      });
      setDraft("");
      setPendingFile(null);
      setConversations((prev) =>
        prev
          .map((c) =>
            c.id === activeId
              ? {
                  ...c,
                  lastMessageAt: sentMessage.createdAt,
                  lastMessage: {
                    type: sentMessage.type,
                    content: sentMessage.content,
                    fileName: sentMessage.fileName,
                    senderName: me?.username || "أنا",
                    createdAt: sentMessage.createdAt,
                  },
                }
              : c
          )
          .sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime())
      );
      // إذا كانت المحادثة مع موظف افتراضي (AI) → اطلب ردّه فوراً
      const activeConv = conversationsRef.current.find((c) => c.id === activeId);
      if (activeConv?.peerIsAI) {
        setAiTyping(true);
        try {
          const aiRes = await requestAIReply(activeId);
          if (aiRes.success && aiRes.data) {
            const aiMessage = aiRes.data as ChatMessageItem;
            setMessages((prev) => {
              if (prev.some((m) => m.id === aiMessage.id)) return prev;
              return [...prev, aiMessage];
            });
            setConversations((prev) =>
              prev
                .map((c) =>
                  c.id === activeId
                    ? {
                        ...c,
                        lastMessageAt: aiMessage.createdAt,
                        lastMessage: {
                          type: aiMessage.type,
                          content: aiMessage.content,
                          fileName: aiMessage.fileName,
                          senderName: activeConv.title,
                          createdAt: aiMessage.createdAt,
                        },
                      }
                    : c
                )
                .sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime())
            );
          } else if (!aiRes.success) {
            toast.error(String(aiRes.error || "تعذر الحصول على رد من الموظف الافتراضي"));
          }
        } finally {
          setAiTyping(false);
        }
      }
    } catch (error: any) {
      toast.error(error?.message || "حدث خطأ أثناء الإرسال");
    } finally {
      setSending(false);
    }
  };

  const handlePickFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > MAX_ATTACHMENT_BYTES) {
      toast.error("حجم الملف يتجاوز الحد الأقصى (25MB)");
      return;
    }
    setPendingFile(file);
  };

  const handleCreateDirect = async () => {
    if (!directTarget) {
      toast.error("اختر المستخدم أولاً");
      return;
    }
    const res = await getOrCreateDirectConversation(directTarget);
    if (!res.success || !res.conversationId) {
      toast.error(String(res.error || "تعذر إنشاء المحادثة"));
      return;
    }
    setIsDirectOpen(false);
    setDirectTarget("");
    await loadBootstrap();
    void openConversation(res.conversationId);
  };

  const handleCreateGroup = async () => {
    const res = await createGroupConversation(groupName, groupDepartment, groupMembers);
    if (!res.success || !res.conversationId) {
      toast.error(String(res.error || "تعذر إنشاء المجموعة"));
      return;
    }
    toast.success("تم إنشاء المجموعة بنجاح");
    setIsGroupOpen(false);
    setGroupName("");
    setGroupDepartment("");
    setGroupMembers([]);
    await loadBootstrap();
    void openConversation(res.conversationId);
  };

  const toggleGroupMember = (userId: string) => {
    setGroupMembers((prev) => (prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]));
  };

  const filteredConversations = React.useMemo(() => {
    const query = listSearch.trim().toLowerCase();
    if (!query) return conversations;
    return conversations.filter(
      (c) => c.title.toLowerCase().includes(query) || (c.subtitle || "").toLowerCase().includes(query)
    );
  }, [conversations, listSearch]);

  const activeConversation = conversations.find((c) => c.id === activeId) || null;

  const contactOptions = contacts.map((contact) => ({
    value: String(contact.id),
    label: contact.isAI
      ? `${contact.username} — ${contact.jobTitle || "موظف افتراضي"} (AI)`
      : contact.jobTitle
        ? `${contact.username} (${contact.jobTitle})`
        : contact.username,
  }));

  if (!canView) {
    return (
      <div className="p-4" dir="rtl">
        <h1 className="text-2xl font-bold text-gray-800 dark:text-white">مركز التواصل</h1>
        <p className="mt-4 text-sm text-slate-500">لا تملك صلاحية الوصول إلى مركز التواصل الداخلي.</p>
      </div>
    );
  }

  return (
    <div className="p-4 h-[calc(100vh-90px)] flex flex-col gap-4" dir="rtl">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-gray-800 dark:text-white flex items-center gap-2">
            <MessagesSquare className="text-blue-600" />
            مركز التواصل
          </h1>
          <p className="text-sm text-slate-500 mt-1">تواصل داخلي فوري بين الموظفين والمدراء — نصوص وصور وملفات</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleToggleAlerts}
            title={alertsEnabled ? "تنبيهات الرسائل مفعّلة (صوت + إشعار) — اضغط للإيقاف" : "تنبيهات الرسائل متوقفة — اضغط للتشغيل"}
            className={`p-2.5 rounded-xl border transition-colors ${
              alertsEnabled
                ? "bg-blue-50 border-blue-200 text-blue-600 dark:bg-blue-900/20 dark:border-blue-800 dark:text-blue-400"
                : "border-slate-200 text-slate-400 hover:text-slate-600 dark:border-slate-700"
            }`}
          >
            {alertsEnabled ? <Bell size={18} /> : <BellOff size={18} />}
          </button>
          {canSend && (
            <React.Fragment>
              <Button className="bg-blue-600 hover:bg-blue-700 text-white" onClick={() => setIsDirectOpen(true)}>
                <Plus size={16} className="ml-1" />
                محادثة جديدة
              </Button>
              {canCreateGroup && (
                <Button variant="outline" onClick={() => setIsGroupOpen(true)}>
                  <Users size={16} className="ml-1" />
                  مجموعة جديدة
                </Button>
              )}
            </React.Fragment>
          )}
        </div>
      </div>

      <div className="flex flex-1 gap-4 min-h-0">
        {/* قائمة المحادثات */}
        <div className={`w-full md:w-80 shrink-0 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 flex-col overflow-hidden ${activeId ? "hidden md:flex" : "flex"}`}>
          <div className="p-3 border-b border-slate-100 dark:border-slate-800">
            <div className="relative">
              <Search size={16} className="absolute top-3 right-3 text-slate-400" />
              <input
                value={listSearch}
                onChange={(e) => setListSearch(e.target.value)}
                placeholder="ابحث في المحادثات..."
                className="w-full h-10 pr-9 pl-3 border rounded-xl bg-slate-50 dark:bg-slate-950 dark:border-slate-800 dark:text-slate-200 text-sm outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto">
            {loading ? (
              <div className="flex justify-center py-10 text-slate-400">
                <Loader2 className="animate-spin" />
              </div>
            ) : filteredConversations.length === 0 ? (
              <p className="text-center text-sm text-slate-400 py-10">
                {listSearch ? "لا توجد نتائج مطابقة" : "لا توجد محادثات — ابدأ محادثة جديدة"}
              </p>
            ) : (
              filteredConversations.map((conversation) => (
                <button
                  key={conversation.id}
                  onClick={() => void openConversation(conversation.id)}
                  className={`w-full flex items-center gap-3 p-3 text-right transition-colors border-b border-slate-50 dark:border-slate-800/60 ${
                    activeId === conversation.id
                      ? "bg-blue-50 dark:bg-blue-900/20"
                      : "hover:bg-slate-50 dark:hover:bg-slate-800/40"
                  }`}
                >
                  <Avatar name={conversation.title} url={conversation.peer?.avatar} />
                  <div className="flex-1 min-w-0">
                    <div className="flex justify-between items-center gap-2">
                      <span className="font-bold text-sm text-slate-800 dark:text-slate-100 truncate">
                        {conversation.title}
                      </span>
                      {conversation.peerIsAI && (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-black bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300 shrink-0">
                          AI
                        </span>
                      )}
                      <span className="text-[10px] text-slate-400 shrink-0">
                        {formatLastMessageAt(conversation.lastMessageAt)}
                      </span>
                    </div>
                    <div className="flex justify-between items-center gap-2 mt-0.5">
                      <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {conversation.lastMessage ? `${conversation.lastMessage.senderName}: ` : ""}
                        {previewText(conversation.lastMessage)}
                      </span>
                      {conversation.unreadCount > 0 && (
                        <span className="bg-blue-600 text-white text-[10px] font-bold rounded-full min-w-[18px] h-[18px] px-1 flex items-center justify-center shrink-0">
                          {conversation.unreadCount}
                        </span>
                      )}
                    </div>
                    <span className="text-[10px] text-slate-400">{conversation.subtitle}</span>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>

        {/* نافذة المحادثة */}
        <div className={`flex-1 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 flex-col overflow-hidden min-w-0 ${activeId ? "flex" : "hidden md:flex"}`}>
          {!activeConversation ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 text-slate-400">
              <MessagesSquare className="w-16 h-16 stroke-[1.2]" />
              <p className="font-bold">اختر محادثة من القائمة لبدء التواصل</p>
            </div>
          ) : (
            <>
              <div className="p-3 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    onClick={() => setActiveId(null)}
                    className="md:hidden p-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-300 shrink-0"
                    title="رجوع إلى المحادثات"
                  >
                    <ChevronRight size={18} />
                  </button>
                  <Avatar name={activeConversation.title} url={activeConversation.peer?.avatar} />
                  <div className="min-w-0">
                    <h2 className="font-bold text-slate-800 dark:text-slate-100 truncate flex items-center gap-2">
                      {activeConversation.title}
                      {activeConversation.peerIsAI && (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-black bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300 shrink-0">
                          AI
                        </span>
                      )}
                    </h2>
                    <p className="text-xs text-slate-400 truncate">{activeConversation.subtitle}</p>
                  </div>
                </div>
                <div className="relative w-full max-w-[150px] md:max-w-xs shrink-0">
                  <Search size={14} className="absolute top-2.5 right-3 text-slate-400" />
                  <input
                    value={messageSearch}
                    onChange={(e) => {
                      const value = e.target.value;
                      setMessageSearch(value);
                      void openConversation(activeConversation.id, value);
                    }}
                    placeholder="ابحث في المحادثة..."
                    className="w-full h-9 pr-8 pl-3 border rounded-xl bg-slate-50 dark:bg-slate-950 dark:border-slate-800 dark:text-slate-200 text-xs outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-slate-50/60 dark:bg-slate-950/40">
                {loadingMessages ? (
                  <div className="flex justify-center py-10 text-slate-400">
                    <Loader2 className="animate-spin" />
                  </div>
                ) : messages.length === 0 ? (
                  <p className="text-center text-sm text-slate-400 py-10">
                    {messageSearch ? "لا توجد رسائل مطابقة للبحث" : "ابدأ المحادثة بأول رسالة"}
                  </p>
                ) : (
                  messages.map((message) => {
                    const isMine = message.sender?.id === me?.id;
                    return (
                      <div key={message.id} className={`flex flex-col ${isMine ? "items-end" : "items-start"}`}>
                        {!isMine && activeConversation.isGroup && (
                          <span className="text-[10px] font-bold text-slate-400 mb-1 mr-1">
                            {message.sender?.username || "مستخدم محذوف"}
                          </span>
                        )}
                        <div
                          className={`max-w-[75%] rounded-2xl px-4 py-2 text-sm shadow-sm ${
                            isMine
                              ? "bg-blue-600 text-white rounded-bl-sm"
                              : "bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-100 dark:border-slate-700 rounded-br-sm"
                          }`}
                        >
                          {message.type === "IMAGE" && message.fileUrl ? (
                            <a href={message.fileUrl} target="_blank" rel="noopener noreferrer">
                              <img
                                src={message.fileUrl}
                                alt={message.fileName || "صورة"}
                                className="max-w-full max-h-72 rounded-xl mb-1"
                              />
                            </a>
                          ) : message.type === "FILE" && message.fileUrl ? (
                            <a
                              href={message.fileUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              download={message.fileName || true}
                              className={`flex items-center gap-2 underline font-bold ${
                                isMine ? "text-white" : "text-blue-600 dark:text-blue-400"
                              }`}
                            >
                              <Download size={16} />
                              <span className="truncate max-w-[220px]">{message.fileName || "ملف"}</span>
                              <span className="text-[10px] opacity-80">{formatFileSize(message.fileSize)}</span>
                            </a>
                          ) : null}
                          {message.content && <p className="whitespace-pre-wrap break-words">{message.content}</p>}
                          <span className={`block text-[10px] mt-1 ${isMine ? "text-blue-100" : "text-slate-400"}`}>
                            {formatMessageTime(message.createdAt)}
                          </span>
                        </div>
                      </div>
                    );
                  })
                )}
                {aiTyping && (
                  <div className="flex items-start">
                    <div className="bg-white dark:bg-slate-800 border border-slate-100 dark:border-slate-700 rounded-2xl rounded-br-sm px-4 py-2 text-sm text-slate-500 dark:text-slate-400 flex items-center gap-2">
                      <Loader2 className="animate-spin" size={14} />
                      {activeConversation.title} يكتب الآن...
                    </div>
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>

              {canSend && (
                <div className="p-3 border-t border-slate-100 dark:border-slate-800">
                  {pendingFile && (
                    <div className="mb-2 inline-flex items-center gap-2 bg-slate-100 dark:bg-slate-800 rounded-xl px-3 py-2 text-xs font-bold text-slate-600 dark:text-slate-300">
                      {pendingFile.type.startsWith("image/") ? <ImageIcon size={14} /> : <FileText size={14} />}
                      <span className="max-w-[220px] truncate">{pendingFile.name}</span>
                      <span className="text-slate-400">({formatFileSize(pendingFile.size)})</span>
                      <button onClick={() => setPendingFile(null)} className="text-red-500 hover:text-red-700">
                        <X size={14} />
                      </button>
                    </div>
                  )}
                  <div className="flex items-end gap-2">
                    <input ref={fileInputRef} type="file" className="hidden" onChange={handlePickFile} />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-600 hover:border-blue-400 transition-colors"
                      title="إرفاق صورة أو ملف"
                    >
                      <Paperclip size={18} />
                    </button>
                    <textarea
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void handleSend();
                        }
                      }}
                      placeholder="اكتب رسالتك... (Enter للإرسال)"
                      rows={1}
                      className="flex-1 resize-none h-12 py-3 px-4 border rounded-xl bg-slate-50 dark:bg-slate-950 dark:border-slate-800 dark:text-slate-200 text-sm outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    <Button
                      className="bg-blue-600 hover:bg-blue-700 text-white h-12 px-5"
                      onClick={() => void handleSend()}
                      disabled={sending || (!draft.trim() && !pendingFile)}
                    >
                      {sending ? <Loader2 className="animate-spin" size={18} /> : <Send size={18} />}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* نافذة محادثة فردية جديدة */}
      <AppModal title="محادثة جديدة" isOpen={isDirectOpen} onClose={() => setIsDirectOpen(false)}>
        <div className="p-4 space-y-4">
          <SearchableSelect
            label="اختر الموظف"
            placeholder="اسم الموظف..."
            searchPlaceholder="ابحث بالاسم..."
            options={contactOptions}
            value={directTarget}
            onChange={(value) => setDirectTarget(String(value))}
          />
          <div className="flex justify-end gap-2">
            <Button className="bg-blue-600 hover:bg-blue-700 text-white" onClick={() => void handleCreateDirect()}>
              فتح المحادثة
            </Button>
            <Button variant="outline" onClick={() => setIsDirectOpen(false)}>
              إلغاء
            </Button>
          </div>
        </div>
      </AppModal>

      {/* نافذة مجموعة جديدة */}
      <AppModal title="مجموعة جديدة" isOpen={isGroupOpen} onClose={() => setIsGroupOpen(false)} size="lg">
        <div className="p-4 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <FormInput
              label="اسم المجموعة"
              value={groupName}
              onChange={(e: any) => setGroupName(e.target.value)}
              placeholder="مثال: فريق المبيعات"
            />
            <FormInput
              label="القسم (اختياري)"
              value={groupDepartment}
              onChange={(e: any) => setGroupDepartment(e.target.value)}
              placeholder="مثال: المبيعات"
            />
          </div>
          <div>
            <label className="text-sm font-medium text-slate-700 dark:text-slate-200 block mb-2">أعضاء المجموعة</label>
            <div className="max-h-56 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-100 dark:divide-slate-800">
              {contacts.length === 0 ? (
                <p className="p-4 text-sm text-slate-400 text-center">لا يوجد موظفون متاحون</p>
              ) : (
                contacts.map((contact) => (
                  <label
                    key={contact.id}
                    className="flex items-center gap-3 p-3 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40"
                  >
                    <input
                      type="checkbox"
                      checked={groupMembers.includes(contact.id)}
                      onChange={() => toggleGroupMember(contact.id)}
                      className="h-4 w-4 accent-blue-600"
                    />
                    <Avatar name={contact.username} url={contact.avatar} size="sm" />
                    <div className="flex-1">
                      <p className="text-sm font-bold text-slate-800 dark:text-slate-100">{contact.username}</p>
                      <p className="text-xs text-slate-400">{contact.jobTitle || "—"}</p>
                    </div>
                  </label>
                ))
              )}
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button className="bg-blue-600 hover:bg-blue-700 text-white" onClick={() => void handleCreateGroup()}>
              إنشاء المجموعة
            </Button>
            <Button variant="outline" onClick={() => setIsGroupOpen(false)}>
              إلغاء
            </Button>
          </div>
        </div>
      </AppModal>
    </div>
  );
}
