/* ==========================================================================
   KERIPIK GOYANG: genuine customer reviews from Shopee

   This file is the ONLY place reviews come from. The page reads it when it loads.
     - While `reviews` is empty (as it is now), visitors see a clearly labelled
       "waiting for review data" panel and a button to the Shopee store.
     - Add real reviews below and they appear as a swipeable row of cards.

   RULES (please keep them):
     1. Only real reviews. Copy the text word for word; never write, shorten into
        something new, or "improve" a review, and never invent names or ratings.
     2. Use only the name Shopee itself shows (or a username the buyer allowed).
     3. Set `verified: true` ONLY when Shopee marks the purchase as verified.
     4. Add `images` only with the buyer's permission.
     5. The average rating is never calculated or shown, on purpose.

   HOW TO ADD A REVIEW
     Copy the example block, remove the leading "//" from each line, fill it in,
     save this file and upload it again (or ask for the site to be rebuilt).
     Put photos in the folder assets/reviews/ and list them under `images`.

   HOW REVIEWS GOT HERE (the `source` field)
     "manual"      someone copied the review by hand from Shopee. The card says so.
     "shopee-api"  the review was imported automatically from Shopee's official API.
                   Nothing in this site does that yet; the label exists so a future
                   integration can mark its reviews honestly.
   ========================================================================== */
window.KG_REVIEWS = {
  // When the reviews were last copied or imported, for example "2026-12-01".
  // It is shown under the cards. Leave it empty if you do not want a date shown.
  updated: "",

  reviews: [
    // {
    //   source: "manual",          // "manual" or "shopee-api"
    //   name: "",                  // the name Shopee shows for the buyer
    //   rating: 5,                 // the real star rating, a whole number from 1 to 5
    //   text: "",                  // the real review text, word for word
    //   variant: "Pedas Nampol",   // optional: the variant the buyer chose
    //   date: "",                  // optional: for example "2026-10-01"
    //   verified: false,           // true ONLY if Shopee shows a verified purchase
    //   images: [],                // optional: [{ src: "assets/reviews/foto-1.webp", alt: "Foto dari pembeli" }]
    // },
  ],
};
