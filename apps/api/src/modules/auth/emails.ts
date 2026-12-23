const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

// User input (like a name) must never be inserted into HTML unescaped.
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

export function verificationEmail(name: string, link: string) {
  const safeName = escapeHtml(name);
  return {
    subject: 'Verify your TicketForge email',
    text: `Hi ${name},\n\nConfirm your email address by opening this link:\n${link}\n\nThe link expires in 24 hours. If you did not sign up, ignore this email.`,
    html: `<p>Hi ${safeName},</p><p><a href="${link}">Confirm your email address</a></p><p>The link expires in 24 hours. If you did not sign up, ignore this email.</p>`,
  };
}
