export async function sendResendEmail(params: {
  to: string[]
  cc?: string[]
  bcc: string[]
  subject: string
  text: string
  html?: string
  attachment?: { filename: string; contentBase64: string }
  extraAttachments?: Array<{ filename: string; contentBase64: string }>
  /** Images intégrées au corps HTML (`<img src="cid:…">`). */
  inlineImages?: Array<{ filename: string; contentBase64: string; contentId: string; contentType: string }>
}): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    throw new Error("RESEND_API_KEY n'est pas configurée sur le serveur")
  }
  const from = process.env.RESEND_FROM || 'soumissions@induni.ch'

  const payload: Record<string, unknown> = {
    from,
    to: params.to,
    ...(params.cc && params.cc.length ? { cc: params.cc } : {}),
    bcc: params.bcc,
    subject: params.subject,
    text: params.text,
  }
  // text stays as the fallback for clients that can't render HTML - Resend (like any mail
  // provider) shows html when both are present.
  if (params.html) payload.html = params.html
  const all = [...(params.attachment ? [params.attachment] : []), ...(params.extraAttachments ?? [])]
  const attachments: Array<Record<string, string>> = all.map((a) => ({ filename: a.filename, content: a.contentBase64 }))
  for (const i of params.inlineImages ?? []) {
    attachments.push({ filename: i.filename, content: i.contentBase64, content_id: i.contentId, content_type: i.contentType })
  }
  if (attachments.length) payload.attachments = attachments

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`Échec de l'envoi (${res.status}) : ${body}`)
  }
}
