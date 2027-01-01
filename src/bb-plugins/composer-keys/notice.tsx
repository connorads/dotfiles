import { useEffect, useState } from 'react';

const NOTICE_MS = 3_000;
const NOTICE_EVENT = 'composer-keys:notice';

// Says what happened, also where no composer is left to say it in.
export const notify = (text: string) => { window.dispatchEvent(new CustomEvent(NOTICE_EVENT, { detail: text })); };

export function Notice() {
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  useEffect(() => {
    const show = (event: Event) => { if (event instanceof CustomEvent) setNotice({ text: String(event.detail) }); };
    window.addEventListener(NOTICE_EVENT, show);
    return () => { window.removeEventListener(NOTICE_EVENT, show); };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => { setNotice(null); }, NOTICE_MS);
    return () => { clearTimeout(timer); };
  }, [notice]);
  return notice && <p className="ck-notice" role="status">{notice.text}</p>;
}
