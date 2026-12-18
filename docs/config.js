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
    },
    // channel pages. pixel_id goes in when the pixel is ready (ET channels: client pixel).
    yetips: {
      mode: "channel", join: "link", bot: "mbr_bridge_bot", pixel_id: "1177448804997644",
      channel_url: "https://t.me/yetips",
      texts: {
        title: "በረከት ስፖርት Tips",
        members: "46 172 subscribers",
        text: "⚽️ የቤቲንግ ቀመሮች\n🆓 ነጻ ትኬቶች\n🎰 ምርጥ ኦዶች\n💯 ከምርጥ ምርጥ ትኬቶች ጋር ያገኛሉ!!",
        handle: "t.me/yetips", logo: "yetips.jpg", lang: "am"
      }
    },
    etsport: {
      mode: "channel", join: "link", bot: "mbr_bridge_bot", pixel_id: "1177448804997644",
      channel_url: "https://t.me/Et_sport_news",
      texts: {
        title: "ET Sport",
        members: "15 753 subscribers",
        text: "Ethiopia Sport\nየሀገር ውስጥ ስፖርታዊ መረጃዎች\nየውጪ ሀገር ስፖርታዊ መረጃዎች\nየቀጥታ ጨዋታዎች ውጤት ⌚\nስፖርታዊ ታሪኮች\nትንተናዎች",
        handle: "t.me/Et_sport_news", logo: "etsport.jpg", lang: "am"
      }
    },
    // our own test channel: run the whole path on a phone before launching a client channel
    mbrtest: {
      mode: "channel", join: "link", bot: "mbr_bridge_bot", pixel_id: "",
      channel_url: "",
      texts: { title: "MBR Bridge test", members: "test channel", text: "Test page. Tap the button, join, then check /stats in the bot.", handle: "", logo: "logo.png", lang: "en" }
    }
    // brand_in: { bot: "...", pixel_id: "...", texts: { title: "...", accent: "#..." } }
    // Channel mode: the page looks like the channel's Telegram preview, the button is a personal invite link.
    // join: "link" (straight in) | "request" (join request, bot approves at once) | "bot" (bot first, then the channel)
    // et_tips: { mode: "channel", join: "link", bot: "brand_bot", pixel_id: "...", channel_url: "https://t.me/et_tips",
    //   texts: { title: "Ethiopia Tips", members: "48 210 subscribers", text: "Daily tips...", handle: "t.me/et_tips", logo: "et_tips.jpg", lang: "en" } }
  }
};
