// WhatsApp customer-service links. The five message templates are the ones the business specified.
// The number comes from the settings (default: the official +62 852-3579-4884). The site never claims 24/7 support.
export const TEMPLATES = {
  general: () => "Halo Keripik Goyang, saya ingin bertanya mengenai produk dan pemesanan.",
  website: () => "Halo Keripik Goyang, saya mengalami masalah ketika menggunakan website. Mohon bantuannya.",
  order: (id) => `Halo Keripik Goyang, saya mengalami kendala pada pesanan saya. Nomor pesanan: ${id}. Mohon bantuannya.`,
  payment: (id) => `Halo Keripik Goyang, saya mengalami kendala saat melakukan pembayaran. Nomor pesanan: ${id}.`,
  complaint: (id) => `Halo Keripik Goyang, saya ingin menyampaikan keluhan terkait pesanan saya. Nomor pesanan: ${id}.`,
};

export const waLink = (number, text) => `https://wa.me/${number}${text ? `?text=${encodeURIComponent(text)}` : ""}`;

/** All the links for a page. With an order code the order-related messages carry the real order number. */
export function whatsappLinks(number, orderCode = null) {
  const id = orderCode ?? "(belum ada)";
  return {
    number,
    general: waLink(number, TEMPLATES.general()),
    website: waLink(number, TEMPLATES.website()),
    order: waLink(number, TEMPLATES.order(id)),
    payment: waLink(number, TEMPLATES.payment(id)),
    complaint: waLink(number, TEMPLATES.complaint(id)),
  };
}
