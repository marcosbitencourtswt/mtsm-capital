/**
 * Selo do banco: sigla com a cor da marca (sem logo oficial: nada de imagem de terceiros nem pedido externo).
 * Banco que não está na lista ganha uma cor fixa derivada do nome.
 */
import { esc } from "./fmt.js";

const BRAND: [RegExp, string, string, string?][] = [ // [nome, sigla, fundo, texto]
  [/nubank|^nu\b/i, "Nu", "#820AD1"],
  [/inter/i, "In", "#FF7A00"],
  [/santander/i, "S", "#EC0000"],
  [/mercado ?pago/i, "MP", "#00B1EA"],
  [/cora/i, "Co", "#FE3E6D"],
  [/\bpan\b|banco pan/i, "Pan", "#0072CE"],
  [/^mais|\bmais!?$/i, "M+", "#5B2C83"],
  [/clara/i, "Cl", "#111111"],
  [/ita[uú]/i, "It", "#EC7000"],
  [/bradesco/i, "B", "#CC092F"],
  [/banco do brasil|^bb\b/i, "BB", "#FCF800", "#003DA5"],
  [/caixa/i, "Cx", "#005CA9"],
  [/c6/i, "C6", "#242424"],
  [/picpay/i, "Pp", "#21C25E"],
  [/pagbank|pagseguro/i, "Pb", "#1BB99A"],
  [/neon/i, "Ne", "#00E5FF", "#0B1F3A"],
  [/will/i, "W", "#FFD500", "#1A1A1A"],
  [/riachuelo|realize/i, "Ri", "#E4002B"],
  [/renner/i, "Re", "#C8102E"],
  [/magalu|magazine/i, "Mg", "#0086FF"],
  [/btg/i, "BTG", "#0B2B5B"],
  [/xp\b/i, "XP", "#1A1A1A"],
  [/sicoob/i, "Sc", "#00A091"],
  [/sicredi/i, "Si", "#3FA110"],
];
const PALETTE = ["#2F6B5E", "#7A5D2B", "#3B5B92", "#8A3B5E", "#4E6B2F", "#6B4E8A", "#2F5F6B", "#8A5A2F"];

export function bankBadge(name: string | null | undefined, size = 32) {
  const n = (name ?? "").trim();
  const hit = BRAND.find(([re]) => re.test(n));
  let label: string, bg: string, fg = "#FFFFFF";
  if (hit) { label = hit[1]; bg = hit[2]; fg = hit[3] ?? fg; }
  else {
    const words = n.split(/\s+/).filter(Boolean);
    label = (words.length > 1 ? words[0]![0]! + words[1]![0]! : n.slice(0, 2)) || "?";
    label = label.charAt(0).toUpperCase() + label.slice(1).toLowerCase();
    let h = 0; for (const ch of n.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    bg = PALETTE[h % PALETTE.length]!;
  }
  const fs = label.length > 2 ? Math.round(size * 0.32) : Math.round(size * 0.4);
  return `<span class="bank-badge" aria-hidden="true" style="width:${size}px;height:${size}px;background:${bg};color:${fg};font-size:${fs}px">${esc(label)}</span>`;
}
