import { useEffect, useRef, useState } from "react";

export function useTimedFeedback<T>(durationMs: number) {
  const [feedback, setFeedback] = useState<T | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const expiresAtRef = useRef<number | null>(null);
  const mounted = useRef(true);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- clear the timer on hide/unmount and settle or resume remaining time when Activity makes it visible again
  useEffect(() => {
    mounted.current = true;
    const expiresAt = expiresAtRef.current;
    if (expiresAt !== null) {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        expiresAtRef.current = null;
        setFeedback(null);
      } else {
        timer.current = setTimeout(() => {
          expiresAtRef.current = null;
          setFeedback(null);
        }, remaining);
      }
    }
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, []);

  const showFeedback = (value: T) => {
    if (!mounted.current) return;
    clearTimeout(timer.current);
    expiresAtRef.current = Date.now() + durationMs;
    setFeedback(() => value);
    timer.current = setTimeout(() => {
      expiresAtRef.current = null;
      setFeedback(null);
    }, durationMs);
  };

  return { feedback, showFeedback };
}

export async function copyWithFeedback(text: string, onCopied: () => void): Promise<void> {
  try {
    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard) return;
    await clipboard.writeText(text);
  } catch {
    return;
  }
  onCopied();
}

export function useCopyFeedback(durationMs = 1_500) {
  const { feedback, showFeedback } = useTimedFeedback<true>(durationMs);
  const latestCopy = useRef(0);

  const copy = (text: string) => {
    const request = ++latestCopy.current;
    void copyWithFeedback(text, () => {
      if (request === latestCopy.current) showFeedback(true);
    });
  };

  return { copied: feedback === true, copy };
}
