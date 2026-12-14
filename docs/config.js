// MBR Bridge beta, landing settings. Public file: no tokens here, only ids that are visible in the page anyway.
window.MBR_CONFIG = {
  // Apps Script web app URL (Deploy -> Web app -> URL ending with /exec)
  backend: "https://script.google.com/macros/s/AKfycbxTePyBke3Sg4fiePDuujYOx4SQg1NBkK7EwJlxI7hOxiWqrMCf10RStYU4zhq4Scag/exec",
  // product used when the link has no ?p=
  default_product: "demo",
  // look up the visitor IP for better FB matching (Apps Script cannot see it)
  ip_lookup: true,
  products: {
    demo: {
      bot: "mbr_bridge_bot",
      pixel_id: "",
      texts: {
        badge: "Exclusive offer",
        title: "Your welcome bonus is waiting",
        text: "Open our Telegram bot to claim it. It takes 10 seconds.",
        button: "Open in Telegram",
        steps: ["Open the bot", "Tap Start", "Get the bonus"],
        fine: "18+ Play responsibly",
        accent: "#FFE600",
        logo: "logo.png",
        lang: "en"
      }
    }
    // xbet_in: { bot: "...", pixel_id: "...", texts: { title: "...", accent: "#..." } }
  }
};
