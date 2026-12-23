"use client";

import * as React from "react";
import { getGeneralSettings } from "@/server/general-settings";

// يُخزَّن سعر الصرف محليًا في وحدة المتصفح حتى لا تتكرر الاستدعاءات لكل خلية/مكوّن
let cachedUsdToSypRate: number | null = null;
let pendingUsdToSypRate: Promise<number> | null = null;

async function fetchUsdToSypRate(): Promise<number> {
  if (cachedUsdToSypRate !== null) return cachedUsdToSypRate;

  if (!pendingUsdToSypRate) {
    pendingUsdToSypRate = getGeneralSettings()
      .then((res) => {
        const rate = Number(res?.data?.usdToSypRate || 0);
        cachedUsdToSypRate = rate > 0 ? rate : 0;
        return cachedUsdToSypRate;
      })
      .catch(() => 0);
  }

  return pendingUsdToSypRate;
}

export function useUsdToSypRate() {
  const [rate, setRate] = React.useState<number>(cachedUsdToSypRate ?? 0);

  React.useEffect(() => {
    let isMounted = true;
    fetchUsdToSypRate().then((fetchedRate) => {
      if (isMounted) setRate(fetchedRate);
    });
    return () => {
      isMounted = false;
    };
  }, []);

  return rate;
}

export const formatSyp = (value: number) =>
  Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 0 });

/**
 * يعرض ما يعادل مبلغ بالدولار بالليرة السورية (حسب سعر الصرف في الإعدادات العامة).
 * لا يعرض شيئًا إذا لم يُضبط سعر الصرف بعد.
 */
export default function SypEquivalent({
  usd,
  className,
}: {
  usd: number;
  className?: string;
}) {
  const rate = useUsdToSypRate();

  if (!rate || rate <= 0) return null;

  return (
    <span
      className={
        className ??
        "block text-[11px] font-bold text-slate-400 dark:text-slate-500"
      }
    >
      ≈ {formatSyp(Number(usd || 0) * rate)} ل.س
    </span>
  );
}
