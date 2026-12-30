import { vi } from "vitest";
import { outboxForTests, type EmailMessage } from "@/server/email";

/**
 * Dernier mail « envoyé » à une adresse. L'envoi part en arrière-plan et passe
 * d'abord par le journal en base (HEP-66) : on l'attend, au lieu de supposer
 * qu'il est déjà dans la boîte d'envoi.
 */
export function mailTo(email: string, subjectStart = ""): Promise<EmailMessage> {
  return vi.waitFor(
    () => {
      const found = outboxForTests().findLast((m) => m.to === email && m.subject.startsWith(subjectStart));
      if (!found) throw new Error(`Aucun mail « ${subjectStart} » pour ${email}`);
      return found;
    },
    { timeout: 10_000, interval: 25 },
  );
}
