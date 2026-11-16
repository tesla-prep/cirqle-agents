/**
 * A message to the monitoring chat from Cirqle Team Bot, the bot that already
 * posts Learning Center alerts there (Telegram Bot API sendMessage). Resolves
 * true once Telegram has it, false when the send failed. Without a bot
 * configured the message is only logged, which counts as sent.
 */
export function monitoringAlert(telegram: { botToken: string; chatId: string } | null): (text: string) => Promise<boolean> {
  return async text => {
    console.warn(`alert: ${text}`);
    if (!telegram) return true;
    try {
      const response = await fetch(`https://api.telegram.org/bot${telegram.botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: telegram.chatId, text }),
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) return true;
      console.error(`alert not sent: Telegram answered ${response.status}`);
    } catch (error) {
      console.error("alert not sent:", error instanceof Error ? error.message : error);
    }
    return false;
  };
}
