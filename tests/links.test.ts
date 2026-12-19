import { describe, expect, it } from 'vitest'
import type { Decision } from '../src/answering/decision.js'
import { brandLinkAllowlist, findLinks, foreignLinkHosts, linkAllowlist, maxForeignLinkHosts, normalizeDomain, phoneDigits } from '../src/answering/links.js'
import { checkLinks } from '../src/answering/pipeline.js'
import { answeringSettingsSchema, storedSettings } from '../src/answering/settings.js'
import type { AnsweringSettings, StoredAnsweringSettings } from '../src/db/schema.js'

const brand = brandLinkAllowlist({ allowedLinkDomains: ['esempio.it'], allowedPhoneNumbers: ['+39 06 1234567'],
  replyContext: 'Scrivici a ordini@negozio-partner.it o prenota su https://prenota.altro.it/tavolo' },
[{ id: 'contatti', topic: 'contatti', body: 'Chiamaci al 02 7654321, dal lunedì al sabato.' }], 'meta')
const refused = (text: string) => foreignLinkHosts(text, brand)

describe('finding links in a draft', () => {
  it('finds URLs, www. forms and bare hosts in Italian copy, without the punctuation after them', () => {
    expect(findLinks('Trovi tutto su www.esempio.it/negozio. Oppure su https://shop.esempio.it/saldi!').map(link => link.kind === 'url' && link.host))
      .toEqual(['shop.esempio.it', 'esempio.it'])
    expect(findLinks('«Visita evil-pay.com/pagamento», grazie!')).toMatchObject([{ kind: 'url', value: 'evil-pay.com/pagamento', host: 'evil-pay.com' }])
    expect(findLinks('Guarda [qui](https://evil.example.org/x?y=1).')).toMatchObject([{ kind: 'url', value: 'https://evil.example.org/x?y=1', host: 'evil.example.org' }])
  })

  it('does not take dotted abbreviations, file names, times or plain e-mail addresses for links', () => {
    expect(findLinks('Gentile Sig.ra Rossi, la P.IVA è nel report.pdf. Apriamo alle 9.30, ecc. Orari:lun-ven ciao:) a presto')).toEqual([])
    expect(findLinks('Scrivi a info@altro.org per informazioni.')).toEqual([])
  })

  it('reads mailto: and tel: links and other clickable schemes', () => {
    expect(findLinks('mailto:x@altro.org?cc=y@esempio.it')).toMatchObject([{ kind: 'mailto',
      addresses: [{ address: 'x@altro.org', host: 'altro.org' }, { address: 'y@esempio.it', host: 'esempio.it' }] }])
    expect(findLinks('Chiamaci: tel:+39 06 1234567 dalle 9.')).toMatchObject([{ kind: 'tel', value: 'tel:+39 06 1234567', digits: '39061234567' }])
    expect(findLinks('javascript:alert(1) whatsapp://send?phone=1').map(link => link.kind === 'scheme' && link.scheme)).toEqual(['javascript', 'whatsapp'])
  })

  it('compares hosts in lower-case ASCII, without www. or trailing dots, folding full-width forms', () => {
    expect(findLinks('https://Café.example/menu')).toMatchObject([{ host: 'xn--caf-dma.example' }])
    expect(findLinks('ＷＷＷ．ＥＳＥＭＰＩＯ．ＩＴ')).toMatchObject([{ host: 'esempio.it' }])
    expect(findLinks('https://esempio.it./chi-siamo')).toMatchObject([{ host: 'esempio.it' }])
    expect(findLinks('https://user@evil.com/')).toMatchObject([{ host: 'evil.com' }])
  })
})

describe('the link guard', () => {
  it('allows the brand\'s domains with their subdomains, the hosts its context links to, and the platform\'s own', () => {
    expect(refused('Trovi tutto su www.esempio.it/negozio e su https://shop.esempio.it/ (sconti!)')).toEqual([])
    expect(refused('Prenota su https://prenota.altro.it/sala')).toEqual([])
    expect(refused('Seguici su facebook.com/esempio e https://www.instagram.com/esempio/.')).toEqual([])
  })

  it('names the hosts that are not the brand\'s, once each, never a path or a query', () => {
    expect(refused('Prenota su https://altro.it/tavolo?token=segreto e su https://altro.it')).toEqual(['altro.it'])
    expect(refused('Guarda [qui](https://evil.example.org/x?y=1) e su esempio.it')).toEqual(['evil.example.org'])
    expect(refused('Visit https://café.example/menu')).toEqual(['xn--caf-dma.example'])
    expect(refused('https://esempio.it@evil.com/')).toEqual(['evil.com'])
  })

  it('never allows a shortened link, even when the brand lists the shortener', () => {
    const listed = linkAllowlist({ platform: null, domains: ['bit.ly', 'esempio.it'], phones: [], texts: [] })
    expect(foreignLinkHosts('Link: bit.ly/abc oppure https://t.co/xyz, https://tinyurl.com/x', listed)).toEqual(['t.co', 'tinyurl.com', 'bit.ly'])
  })

  it('checks what an allowed link carries in its query or fragment', () => {
    expect(refused('https://l.facebook.com/l.php?u=https%3A%2F%2Fevil.com%2F')).toEqual(['evil.com'])
    expect(refused('https://l.facebook.com/l.php?u=https%3A%2F%2Fesempio.it%2F%3Futm_source%3Dfacebook.com')).toEqual([])
    expect(refused('https://esempio.it/#ref=evil.net')).toEqual(['evil.net'])
  })

  it('allows a mailto: address on a brand domain or named in the context, and a tel: number that is the brand\'s', () => {
    expect(refused('Scrivi a mailto:info@esempio.it o mailto:ordini@negozio-partner.it')).toEqual([])
    expect(refused('mailto:x@altro.org?cc=y@esempio.it')).toEqual(['altro.org'])
    expect(refused('mailto:info@esempio.it?cc=x@evil.org&bcc=y@evil.net')).toEqual(['evil.org', 'evil.net'])
    expect(refused('mailto:info@esempio.it,x@evil.org')).toEqual(['evil.org'])
    expect(refused('mailto:?subject=ciao')).toEqual(['mailto:'])
    expect(refused('Chiama tel:+39061234567, tel:0039 06 1234567, tel:06-1234567 o tel:+39 02 7654321')).toEqual([])
    expect(refused('Chiama tel:3331112222')).toEqual(['tel:'])
    expect(refused('Chiama tel:112')).toEqual(['tel:'])
  })

  it('checks what a mailto: query or fragment carries for foreign links', () => {
    expect(refused('mailto:sales@esempio.it?body=See%20https%3A%2F%2Fevil.com')).toEqual(['evil.com'])
    expect(refused('mailto:info@esempio.it?subject=hi%20https%3A%2F%2Fevil.com')).toEqual(['evil.com'])
    expect(refused('mailto:info@esempio.it?body=https%3A%2F%2Fbit.ly%2Fx')).toEqual(['bit.ly'])
    expect(refused('mailto:info@esempio.it?body=Prenota%20https%3A%2F%2Fprenota.altro.it%2Ftavolo')).toEqual([])
    expect(refused('mailto:info@esempio.it')).toEqual([])
    expect(refused('mailto:info@esempio.it#https://evil.com')).toEqual(['evil.com'])
    expect(refused(`mailto:info@esempio.it?body=${'a'.repeat(2100)}%20https%3A%2F%2Fevil%2Ecom`)).toEqual(['mailto:'])
    expect(refused('mailto:info@esempio.it?body=https%3A%2F%2Fevil%2Ecom%20%')).toEqual(['evil.com'])
    expect(refused('mailto:info@esempio.it?cc=x%40evil.com%')).toEqual(['evil.com'])
    expect(refused('mailto:info@esempio.it?subject=Ciao%20100%25%')).toEqual([])
    expect(refused('mailto:info@esempio.it?body=https%3A%2F%2Fesempio.it%2F%3Fnext%3Dhttps%253A%252F%252Fesempio.it%252F%253Fx%253D1')).toEqual(['esempio.it'])
  })

  it('refuses any other clickable scheme, and ignores plain e-mail addresses', () => {
    expect(refused('Clicca javascript:alert(1) o whatsapp://send?phone=1 o sms:+391234567')).toEqual(['javascript:', 'whatsapp:', 'sms:'])
    expect(refused('Scrivi a info@altro.org')).toEqual([])
  })

  it('allows only the channel\'s own platform', () => {
    const youtube = brandLinkAllowlist({ allowedLinkDomains: [], allowedPhoneNumbers: [], replyContext: '' }, [], 'youtube')
    expect(foreignLinkHosts('https://youtu.be/abc e https://www.youtube.com/watch?v=abc', youtube)).toEqual([])
    expect(foreignLinkHosts('https://www.facebook.com/esempio', youtube)).toEqual(['facebook.com'])
    expect(foreignLinkHosts('https://youtu.be/abc', brand)).toEqual(['youtu.be'])
  })

  it('keeps at most twenty hosts', () => {
    const text = Array.from({ length: 30 }, (_, index) => `https://host${index}.example.org`).join(' ')
    expect(foreignLinkHosts(text, brand)).toHaveLength(maxForeignLinkHosts)
  })
})

describe('the brand\'s domains and numbers in the settings', () => {
  it('normalises a domain and refuses what is not one', () => {
    expect(['https://www.Esempio.IT/shop', '*.esempio.it', ' WWW.esempio.it ', 'esempio.it.'].map(normalizeDomain)).toEqual(Array(4).fill('esempio.it'))
    expect(normalizeDomain('café.it')).toBe('xn--caf-dma.it')
    expect(['localhost', 'user@esempio.it', 'ftp://esempio.it', '1.2.3.4', ''].map(normalizeDomain)).toEqual(Array(5).fill(null))
    expect(phoneDigits('+39 (06) 123-4567')).toBe('39061234567')
    expect(phoneDigits('0039 06 1234567')).toBe('39061234567')
  })

  const valid = { enabled: true, drafts: true, kinds: { messages: true, comments: true }, decisionPrompt: 'Answer.', decisionThreshold: 0.9, voice: '',
    delaySeconds: 120, cases: [] }

  it('takes allowedLinkDomains and allowedPhoneNumbers, normalised, empty by default', () => {
    expect(answeringSettingsSchema.parse(valid)).toMatchObject({ allowedLinkDomains: [], allowedPhoneNumbers: [] })
    expect(answeringSettingsSchema.parse({ ...valid, allowedLinkDomains: ['https://www.Esempio.it/', 'esempio.it', 'shop.altro.it'],
      allowedPhoneNumbers: [' +39 06 1234567 '] })).toMatchObject({ allowedLinkDomains: ['esempio.it', 'shop.altro.it'], allowedPhoneNumbers: ['+39 06 1234567'] })
    expect(answeringSettingsSchema.safeParse({ ...valid, allowedLinkDomains: ['not a domain'] }).success).toBe(false)
    expect(answeringSettingsSchema.safeParse({ ...valid, allowedPhoneNumbers: ['call us'] }).success).toBe(false)
    expect(answeringSettingsSchema.safeParse({ ...valid, allowedPhoneNumbers: ['12345'] }).success).toBe(false)
  })

  it('reads settings stored before the lists existed as empty lists', () => {
    const old = answeringSettingsSchema.parse(valid) as StoredAnsweringSettings
    delete old.allowedLinkDomains
    delete old.allowedPhoneNumbers
    expect(storedSettings(old)).toMatchObject({ allowedLinkDomains: [], allowedPhoneNumbers: [] })
  })
})

describe('the link guard on a draft', () => {
  const settings = { ...answeringSettingsSchema.parse({ enabled: true, drafts: true, kinds: { messages: true, comments: true }, decisionPrompt: 'Answer.',
    decisionThreshold: 0.9, voice: '', delaySeconds: 120, cases: [], allowedLinkDomains: ['esempio.it'] }) } satisfies AnsweringSettings
  const candidate = { tenant: { organizationId: 'org', version: 1, settings, context: [], messagesEnabledAt: null, commentsEnabledAt: null,
    createdAt: new Date(), updatedAt: new Date() }, channel: { platform: 'meta' } } as unknown as Parameters<typeof checkLinks>[0]
  const decision = { outcome: 'auto', reason: 'above_threshold' } as Decision
  const drafted = (text: string | null, outcome: Decision['outcome'] = 'auto') => ({ decision: { ...decision, outcome },
    draft: text === null ? null : { text, model: 'm', output: { needsReply: true, reply: text, language: 'it', summary: '', flags: [] } }, flags: [], draftErrorCode: null })

  it('sends a cleared item with a foreign link to a person, and records the hosts on every draft', () => {
    expect(checkLinks(candidate, drafted('Prenota su https://altro.it/x?token=1'))).toMatchObject({ decision: { outcome: 'review', reason: 'guard_foreign_link' },
      foreignLinkHosts: ['altro.it'] })
    expect(checkLinks(candidate, drafted('Prenota su https://altro.it/x', 'review'))).toMatchObject({ decision: { outcome: 'review', reason: 'above_threshold' },
      foreignLinkHosts: ['altro.it'] })
    expect(checkLinks(candidate, drafted('Prenota su esempio.it/tavolo'))).toMatchObject({ decision: { outcome: 'auto' }, foreignLinkHosts: [] })
    expect(checkLinks(candidate, drafted(null))).toMatchObject({ decision: { outcome: 'auto' }, foreignLinkHosts: null })
  })
})
