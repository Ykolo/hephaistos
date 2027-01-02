import type { CompanyInfo } from "@/lib/company";
import { formatLongDate } from "@/lib/dates";
import { formatPrice } from "@/lib/format";
import { RETURN_KIND_LABEL, type ReturnKind } from "@/lib/returns";
import { renderHtml, renderText, type Block } from "./layout";

/**
 * Les mails transactionnels du lot 6 (HEP-66), un gabarit par événement.
 *
 * « Commande reçue » et « paiement accepté » ne font qu'un
 * (`commande-confirmee`) : avec Stripe Checkout, la commande n'existe qu'une
 * fois le paiement confirmé par le webhook. Deux mails à quelques secondes
 * d'intervalle donneraient l'impression d'un bug (recommandation de l'issue).
 *
 * Les noms de gabarits sont ceux de `TRANSITION_EMAIL` (`services/orders.ts`),
 * plus le mot de passe oublié, déclenché par Better Auth.
 */

/** Une commande telle que les mails la racontent. Aucune donnée interne (note admin, Stripe). */
export type OrderEmailData = {
  number: string;
  /** Page de suivi par jeton public : lisible sans compte. */
  trackingPageUrl: string;
  items: { name: string; qty: number; unitPriceCents: number }[];
  discountCents: number;
  shippingCents: number;
  totalCents: number;
  preorderShipsAt: Date | null;
  /** Relais choisi (HEP-71), nom et adresse. Absent : livraison à domicile. */
  pickupPoint?: string | null;
};

export type ShipmentEmailData = {
  carrier: string | null;
  trackingNumber: string | null;
};

/** Une demande de retour (HEP-73), telle que ses mails la racontent. */
export type ReturnEmailData = {
  kind: ReturnKind;
  items: { name: string; qty: number }[];
  /** Précision du client. Vide pour une rétractation. */
  reason: string;
  requestedAt: Date;
  /** Page où suivre la demande. */
  pageUrl: string;
};

export type TemplateData = {
  "retour-demande": { order: OrderEmailData; request: ReturnEmailData };
  "retour-accepte": {
    order: OrderEmailData;
    request: ReturnEmailData;
    /** Consigne de l'atelier, si elle en a laissé une. */
    note: string | null;
    /** Où renvoyer le colis. `null` : rien à renvoyer. */
    returnAddress: string | null;
    /** Étiquette prépayée : son lien, `"pending"` si elle suit, `null` sinon. */
    labelUrl: string | null;
  };
  "retour-etiquette": { order: OrderEmailData; labelUrl: string };
  "retour-refuse": { order: OrderEmailData; request: ReturnEmailData; note: string };
  "commande-confirmee": { order: OrderEmailData };
  "precommande-enregistree": { order: OrderEmailData };
  "commande-expediee": { order: OrderEmailData; shipment: ShipmentEmailData | null };
  "precommande-expediee": { order: OrderEmailData; shipment: ShipmentEmailData | null };
  /** Date d'expédition changée après l'achat (HEP-42). `order.preorderShipsAt` : la nouvelle. */
  "precommande-decalee": { order: OrderEmailData; previous: Date | null };
  /** `reviewUrl` : dépôt d'avis par le jeton de la commande (HEP-90). */
  "commande-livree": { order: OrderEmailData; reviewUrl: string };
  "commande-annulee": { order: OrderEmailData; reason: string | null; refunded: boolean };
  "remboursement": { order: OrderEmailData; amountCents: number };
  "remboursement-partiel": { order: OrderEmailData; amountCents: number | null };
  "mot-de-passe-oublie": { url: string };
};

export type TemplateName = keyof TemplateData;

export type RenderedEmail = { subject: string; text: string; html: string };

type Content = { subject: string; preheader: string; blocks: Block[]; reason: string };

const ORDER_REASON = "Vous recevez ce message à propos d'une commande passée sur notre boutique.";
const BANK_DELAY = "Selon votre banque, le montant apparaît sur votre compte sous 5 à 10 jours ouvrés.";

const CARRIERS: Record<string, string> = {
  colissimo: "Colissimo",
  mondial_relay: "Mondial Relay",
};

/** Récapitulatif : lignes, remise, livraison, total. Le même dans chaque mail de commande. */
function summary(order: OrderEmailData): Block[] {
  const rows = order.items.map((i) => ({
    label: `${i.name} × ${i.qty}`,
    value: formatPrice(i.unitPriceCents * i.qty),
  }));
  if (order.discountCents > 0) rows.push({ label: "Remise", value: `−${formatPrice(order.discountCents)}` });
  rows.push({ label: "Livraison", value: order.shippingCents === 0 ? "Offerte" : formatPrice(order.shippingCents) });
  return [
    { kind: "heading", text: `Commande ${order.number}` },
    { kind: "lines", rows: [...rows, { label: "Total TTC", value: formatPrice(order.totalCents), strong: true }] },
    ...(order.pickupPoint ? [{ kind: "paragraph" as const, text: `Votre point relais : ${order.pickupPoint}` }] : []),
  ];
}

/** Précommande à plusieurs articles : ils s'attendent (HEP-51). */
function togetherBlock(order: OrderEmailData): Block[] {
  if (order.items.length < 2) return [];
  return [{ kind: "paragraph", text: "Tous vos articles partiront ensemble, en un seul colis." }];
}

function followButton(order: OrderEmailData): Block {
  return { kind: "button", label: "Suivre ma commande", url: order.trackingPageUrl };
}

function shippedBlocks(order: OrderEmailData, shipment: ShipmentEmailData | null): Block[] {
  const carrier = shipment?.carrier ? (CARRIERS[shipment.carrier] ?? shipment.carrier) : null;
  const blocks: Block[] = [];
  if (carrier || shipment?.trackingNumber) {
    blocks.push({
      kind: "lines",
      rows: [
        ...(carrier ? [{ label: "Transporteur", value: carrier }] : []),
        ...(shipment?.trackingNumber ? [{ label: "Numéro de suivi", value: shipment.trackingNumber }] : []),
      ],
    });
  }
  // Notre page, jamais celle du transporteur (HEP-72) : son suivi met quelques
  // heures à s'activer, et si l'étiquette est refaite, notre lien reste bon.
  blocks.push({ kind: "button", label: "Suivre mon colis", url: order.trackingPageUrl });
  if (shipment?.trackingNumber) {
    blocks.push({ kind: "note", text: "Le suivi du transporteur peut mettre quelques heures à s'activer." });
  }
  return blocks;
}

const dateTime = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", dateStyle: "long", timeStyle: "short" });

function returnSummary(request: ReturnEmailData): Block[] {
  return [
    { kind: "heading", text: RETURN_KIND_LABEL[request.kind] },
    { kind: "lines", rows: request.items.map((i) => ({ label: i.name, value: `× ${i.qty}` })) },
    ...(request.reason ? [{ kind: "paragraph" as const, text: `Votre message : ${request.reason}` }] : []),
  ];
}

function returnButton(request: ReturnEmailData): Block {
  return { kind: "button", label: "Suivre mon retour", url: request.pageUrl };
}

const PACKING = "Glissez dans le colis un papier avec votre numéro de commande, et gardez la preuve de dépôt.";

const CONTENT: { [K in TemplateName]: (data: TemplateData[K]) => Content } = {
  "commande-confirmee": ({ order }) => ({
    subject: `Votre commande ${order.number} est confirmée`,
    preheader: "Paiement reçu : nous préparons votre colis.",
    reason: ORDER_REASON,
    blocks: [
      { kind: "paragraph", text: "Merci pour votre commande." },
      {
        kind: "paragraph",
        text: "Votre paiement est accepté et votre commande est enregistrée. Nous préparons votre colis et vous écrirons dès son départ.",
      },
      ...summary(order),
      followButton(order),
    ],
  }),

  "precommande-enregistree": ({ order }) => ({
    subject: `Votre précommande ${order.number} est enregistrée`,
    preheader: "Paiement reçu : votre précommande est réservée.",
    reason: ORDER_REASON,
    blocks: [
      { kind: "paragraph", text: "Merci pour votre précommande." },
      {
        kind: "paragraph",
        text: order.preorderShipsAt
          ? `Votre paiement est accepté. Expédition prévue à partir du ${formatLongDate(order.preorderShipsAt)} : nous vous écrirons dès le départ du colis.`
          : "Votre paiement est accepté. Nous vous confirmerons la date d'expédition, et vous écrirons dès le départ du colis.",
      },
      ...togetherBlock(order),
      ...summary(order),
      followButton(order),
    ],
  }),

  "commande-expediee": ({ order, shipment }) => ({
    subject: `Votre commande ${order.number} est en route`,
    preheader: "Votre colis vient de partir.",
    reason: ORDER_REASON,
    blocks: [
      { kind: "paragraph", text: "Bonne nouvelle : votre colis vient de partir." },
      ...shippedBlocks(order, shipment),
      ...summary(order),
    ],
  }),

  "precommande-expediee": ({ order, shipment }) => ({
    subject: `Votre précommande ${order.number} est en route`,
    preheader: "L'attente est finie : votre colis vient de partir.",
    reason: ORDER_REASON,
    blocks: [
      { kind: "paragraph", text: "Merci de votre patience : votre précommande vient de partir." },
      ...shippedBlocks(order, shipment),
      ...summary(order),
    ],
  }),

  "precommande-decalee": ({ order, previous }) => {
    const next = order.preorderShipsAt;
    const later = !previous || !next || next > previous;
    return {
      subject: `Votre précommande ${order.number} change de date`,
      preheader: next ? `Expédition prévue à partir du ${formatLongDate(next)}.` : "La date d'expédition a changé.",
      reason: ORDER_REASON,
      blocks: [
        {
          kind: "paragraph",
          text: later
            ? "L'expédition de votre précommande est repoussée. Nous vous prions de nous en excuser."
            : "Bonne nouvelle : votre précommande partira plus tôt que prévu.",
        },
        {
          kind: "lines",
          rows: [
            ...(previous ? [{ label: "Date annoncée", value: formatLongDate(previous) }] : []),
            { label: "Nouvelle date", value: next ? formatLongDate(next) : "À confirmer", strong: true },
          ],
        },
        {
          kind: "paragraph",
          text: later
            ? "Vous n'avez rien à faire si cette date vous convient. Sinon, répondez à ce message : nous annulerons votre commande et vous rembourserons intégralement."
            : "Vous n'avez rien à faire : nous vous écrirons dès le départ du colis.",
        },
        ...togetherBlock(order),
        ...summary(order),
        followButton(order),
      ],
    };
  },

  "commande-livree": ({ order, reviewUrl }) => ({
    subject: `Votre commande ${order.number} est livrée`,
    preheader: "Votre colis est arrivé.",
    reason: ORDER_REASON,
    blocks: [
      { kind: "paragraph", text: "Votre colis est arrivé. Nous espérons que vos soins vous plairont." },
      {
        kind: "paragraph",
        text: "Un produit abîmé, un colis incomplet, un retour ? Faites votre demande depuis la page de votre commande, ou répondez simplement à ce message.",
      },
      followButton(order),
      {
        kind: "paragraph",
        text: "Une fois vos soins essayés, dites-nous ce que vous en pensez, en bien ou en mal : votre avis aide les autres clients à choisir.",
      },
      { kind: "button", label: "Laisser un avis", url: reviewUrl },
    ],
  }),

  "commande-annulee": ({ order, reason, refunded }) => ({
    subject: `Votre commande ${order.number} est annulée`,
    preheader: refunded ? "Commande annulée et remboursée." : "Votre commande a été annulée.",
    reason: ORDER_REASON,
    blocks: [
      { kind: "paragraph", text: `Votre commande ${order.number} a été annulée.` },
      ...(reason ? [{ kind: "paragraph" as const, text: `Motif : ${reason}` }] : []),
      refunded
        ? { kind: "paragraph", text: `Le montant payé, ${formatPrice(order.totalCents)}, vous est intégralement remboursé sur le moyen de paiement utilisé.` }
        : { kind: "paragraph", text: "Aucun montant ne vous a été débité." },
      ...(refunded ? [{ kind: "note" as const, text: BANK_DELAY }] : []),
      {
        kind: "paragraph",
        text: "Une question ? Répondez simplement à ce message.",
      },
    ],
  }),

  "remboursement": ({ order, amountCents }) => ({
    subject: `Remboursement de votre commande ${order.number}`,
    preheader: `${formatPrice(amountCents)} remboursés.`,
    reason: ORDER_REASON,
    blocks: [
      {
        kind: "paragraph",
        text: `Nous avons remboursé ${formatPrice(amountCents)} au titre de votre commande ${order.number}, sur le moyen de paiement utilisé.`,
      },
      { kind: "note", text: BANK_DELAY },
      followButton(order),
    ],
  }),

  "remboursement-partiel": ({ order, amountCents }) => ({
    subject: `Remboursement partiel de votre commande ${order.number}`,
    preheader: "Un remboursement partiel a été effectué.",
    reason: ORDER_REASON,
    blocks: [
      {
        kind: "paragraph",
        text:
          amountCents != null
            ? `Nous avons remboursé ${formatPrice(amountCents)} au titre de votre commande ${order.number}, sur le moyen de paiement utilisé.`
            : `Nous avons effectué un remboursement partiel au titre de votre commande ${order.number}, sur le moyen de paiement utilisé.`,
      },
      { kind: "note", text: BANK_DELAY },
      followButton(order),
    ],
  }),

  // Accusé de réception d'une rétractation : contenu, date et heure de la
  // déclaration, sur un support durable (code de la consommation, art. L221-21).
  "retour-demande": ({ order, request }) => ({
    subject:
      request.kind === "WITHDRAWAL"
        ? `Votre rétractation pour la commande ${order.number}`
        : `Votre demande de retour pour la commande ${order.number}`,
    preheader: "Nous avons bien reçu votre demande.",
    reason: ORDER_REASON,
    blocks: [
      {
        kind: "paragraph",
        text: `Nous avons bien reçu votre ${
          request.kind === "WITHDRAWAL" ? "déclaration de rétractation" : "demande de retour"
        } pour la commande ${order.number}, le ${dateTime.format(request.requestedAt)} (heure de Paris).`,
      },
      ...returnSummary(request),
      {
        kind: "paragraph",
        text: "Nous l'examinons et vous écrirons pour la suite. N'envoyez pas encore le colis : nous vous indiquerons où et comment.",
      },
      { kind: "note", text: "Conservez ce message : il atteste de la date de votre demande." },
      returnButton(request),
    ],
  }),

  "retour-accepte": ({ order, request, note, returnAddress, labelUrl }) => {
    const ours = request.kind === "DEFECT";
    const steps: Block[] = !returnAddress
      ? [{ kind: "paragraph", text: "Vous n'avez rien à renvoyer : nous préparons votre remboursement." }]
      : labelUrl === "pending"
        ? [{ kind: "paragraph", text: "Les frais de renvoi sont à notre charge. Attendez l'étiquette prépayée avant d'expédier : elle vous parviendra dans un prochain message." }]
        : [
            ...(labelUrl
              ? [
                  { kind: "paragraph" as const, text: "Les frais de renvoi sont à notre charge. Imprimez l'étiquette, collez-la sur le colis et déposez-le chez le transporteur." },
                  { kind: "button" as const, label: "Télécharger l'étiquette", url: labelUrl },
                ]
              : [
                  { kind: "paragraph" as const, text: `Renvoyez les produits à cette adresse : ${returnAddress}` },
                  {
                    kind: "paragraph" as const,
                    text: ours
                      ? "Les frais de renvoi sont à notre charge : gardez le reçu, nous vous les remboursons."
                      : request.kind === "WITHDRAWAL"
                        ? "Expédiez-les dans les 14 jours suivant votre demande, scellés et dans leur emballage d'origine. Les frais de renvoi sont à votre charge."
                        : "Les frais de renvoi sont à votre charge.",
                  },
                ]),
            { kind: "note", text: PACKING },
          ];
    return {
      subject: `Votre retour est accepté — commande ${order.number}`,
      preheader: returnAddress ? "Voici comment renvoyer vos produits." : "Nous préparons votre remboursement.",
      reason: ORDER_REASON,
      blocks: [
        { kind: "paragraph", text: `Votre demande de retour pour la commande ${order.number} est acceptée.` },
        ...(note ? [{ kind: "paragraph" as const, text: note }] : []),
        ...steps,
        ...returnSummary(request),
        returnButton(request),
      ],
    };
  },

  "retour-etiquette": ({ order, labelUrl }) => ({
    subject: `Votre étiquette de retour — commande ${order.number}`,
    preheader: "Imprimez-la et déposez votre colis.",
    reason: ORDER_REASON,
    blocks: [
      {
        kind: "paragraph",
        text: "Votre étiquette de retour prépayée est prête. Imprimez-la, collez-la sur le colis et déposez-le chez le transporteur.",
      },
      { kind: "button", label: "Télécharger l'étiquette", url: labelUrl },
      { kind: "note", text: PACKING },
    ],
  }),

  "retour-refuse": ({ order, request, note }) => ({
    subject: `Votre demande de retour — commande ${order.number}`,
    preheader: "Nous ne pouvons pas accepter ce retour.",
    reason: ORDER_REASON,
    blocks: [
      { kind: "paragraph", text: `Nous ne pouvons pas accepter votre retour pour la commande ${order.number}.` },
      { kind: "paragraph", text: `Motif : ${note}` },
      ...returnSummary(request),
      { kind: "paragraph", text: "Vous n'êtes pas d'accord, ou un élément nous a échappé ? Répondez simplement à ce message." },
    ],
  }),

  "mot-de-passe-oublie": ({ url }) => ({
    subject: "Réinitialiser votre mot de passe",
    preheader: "Choisissez un nouveau mot de passe.",
    reason: "Vous recevez ce message parce qu'une réinitialisation du mot de passe a été demandée pour votre compte.",
    blocks: [
      { kind: "paragraph", text: "Vous avez demandé à réinitialiser le mot de passe de votre compte Héphaïstos." },
      { kind: "button", label: "Choisir un nouveau mot de passe", url },
      {
        kind: "note",
        text: "Ce lien est valable une heure. Si vous n'êtes pas à l'origine de cette demande, ignorez ce message : votre mot de passe actuel reste valable.",
      },
    ],
  }),
};

export const TEMPLATE_NAMES = Object.keys(CONTENT) as TemplateName[];

export function isTemplateName(name: string): name is TemplateName {
  return Object.hasOwn(CONTENT, name);
}

/** Sujet, texte brut et HTML d'un gabarit. Pur : aucun accès réseau, base ou horloge. */
export function renderEmail<K extends TemplateName>(
  template: K,
  data: TemplateData[K],
  company: CompanyInfo,
): RenderedEmail {
  const content = CONTENT[template](data);
  const layout = { preheader: content.preheader, blocks: content.blocks, company, reason: content.reason };
  return { subject: content.subject, text: renderText(layout), html: renderHtml(layout, content.subject) };
}
