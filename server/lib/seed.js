// THE CENTRAL CATALOGUE CONFIGURATION: the two products and the approved bundle compositions.
//
// Prices, bundle prices, discounts and stock are NOT here on purpose: they are business decisions that were never
// supplied, so they start empty and are set by the owner in the admin dashboard. Nothing in this project invents them.
//
// To change the rules for bundles later, edit the compositions below. Each composition lists how many packs of each
// product it contains; the total of every composition MUST equal totalPacks (the server refuses to start otherwise).
// New compositions are added to the database on the next start; existing ones are never overwritten, so the owner can
// disable or re-price them in the dashboard without losing the change. To retire one for good, disable it there.
export const SEED_PRODUCTS = [
  {
    sku: "pedas-nampol",
    name: "Pedas Nampol",
    flavor: "pedas",
    tagline: "Sekali goyang, pedasnya langsung nampol.",
    description: "Pedas gurih yang bikin nagih di setiap gigitan.",
    weightG: 120,
    image: "/assets/img/pack-pedas-nampol.webp",
  },
  {
    sku: "manis-ngegas",
    name: "Manis Ngegas",
    flavor: "manis",
    tagline: "Manis dulu, pedasnya nyusul ngegas.",
    description: "Perpaduan manis dan pedas yang bikin ketagihan.",
    weightG: 120,
    image: "/assets/img/pack-manis-ngegas.webp",
  },
];

const P = "pedas-nampol";
const M = "manis-ngegas";
const label = (p, m) => [p ? `${p} Pedas Nampol` : null, m ? `${m} Manis Ngegas` : null].filter(Boolean).join(" + ");

export const SEED_BUNDLES = [
  {
    code: "duo",
    name: "Bundle 2 · Mixed Duo",
    description: "Satu pack merah dan satu pack kuning.",
    totalPacks: 2,
    compositions: [{ id: "A", label: label(1, 1), items: { [P]: 1, [M]: 1 } }],
  },
  {
    code: "trio",
    name: "Bundle 3 · Trio",
    description: "Tiga pack, pilih rasa yang lebih banyak.",
    totalPacks: 3,
    compositions: [
      { id: "A", label: label(2, 1), items: { [P]: 2, [M]: 1 } },
      { id: "B", label: label(1, 2), items: { [P]: 1, [M]: 2 } },
    ],
  },
  {
    code: "family",
    name: "Bundle 5 · Family Pack",
    description: "Lima pack untuk berbagi, atur komposisi rasanya.",
    totalPacks: 5,
    compositions: [
      { id: "A", label: label(4, 1), items: { [P]: 4, [M]: 1 } },
      { id: "B", label: label(3, 2), items: { [P]: 3, [M]: 2 } },
      { id: "C", label: label(2, 3), items: { [P]: 2, [M]: 3 } },
      { id: "D", label: label(1, 4), items: { [P]: 1, [M]: 4 } },
    ],
  },
];
