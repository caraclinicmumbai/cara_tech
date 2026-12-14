// Read — and, deliberately, switch on — WhatsApp calling for the clinic number (§whatsapp
// calls). Meta keeps calling OFF until the number's settings say otherwise, and it needs a
// messaging limit of at least 2,000 a day.
//
// Usage:
//   ./node_modules/.bin/dotenv -e .env.local -- npx tsx scripts/whatsappCalling.ts          # show settings
//   WA_CALLING_ENABLE=1 ./node_modules/.bin/dotenv -e .env.local -- npx tsx scripts/whatsappCalling.ts
//
// Enabling makes the WhatsApp call icon appear for patients chatting with the clinic, so
// patients can call in from then on — have the dock (WHATSAPP_CALLING=on) live first.
import { enableCalling, getCallingSettings } from "../lib/providers/whatsappCalls";

async function main() {
  if (process.env.WA_CALLING_ENABLE === "1") {
    const res = await enableCalling();
    console.log(res.ok ? "Calling enabled." : `Could not enable calling: ${res.error}`);
  }
  const settings = await getCallingSettings();
  console.log(settings.ok ? JSON.stringify(settings.data, null, 2) : `Could not read settings: ${settings.error}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
