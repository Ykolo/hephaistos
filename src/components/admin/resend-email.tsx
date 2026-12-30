"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { resendEmail } from "@/server/actions/admin-emails";

const FAILURE = "Resend refuse toujours l'envoi.";

export function ResendEmailButton({ emailId }: { emailId: string }) {
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  return (
    <div className="grid justify-items-start gap-1">
      <button
        type="button"
        disabled={pending}
        className="cursor-pointer border-0 bg-transparent p-0 text-[13px] underline underline-offset-4 disabled:opacity-50"
        onClick={() =>
          startTransition(async () => {
            const result = await resendEmail({ emailId });
            if (!result.ok) setMessage({ ok: false, text: result.message });
            else if (result.data.outcome === "sent") setMessage({ ok: true, text: "Envoyé." });
            else setMessage({ ok: false, text: FAILURE });
            router.refresh();
          })
        }
      >
        {pending ? "Envoi…" : "Renvoyer"}
      </button>
      {message && (
        <span role={message.ok ? "status" : "alert"} className={`text-[12px] ${message.ok ? "text-green-700" : "text-red-700"}`}>
          {message.text}
        </span>
      )}
    </div>
  );
}
