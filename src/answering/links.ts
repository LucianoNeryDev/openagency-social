import type { AnsweringContextEntry, AnsweringSettings, Platform } from '../db/schema.js'

/**
 * The link guard of automatic answers (`guard_foreign_link`). A draft goes
 * out without a person only when every link in it is the brand's own: a
 * host on the tenant's `allowedLinkDomains` (or a subdomain of one), a host
 * its answering context names, or the channel's own platform. Shortened
 * links are never the brand's, whatever the lists say: nobody can tell where
 * they lead. `mailto:` addresses count by their domain (or exactly, when the
 * context names the address), `tel:` numbers only when they are the
 * brand's (`allowedPhoneNumbers`, or a number in the context), and any other
 * clickable scheme (`javascript:`, `sms:`, `whatsapp:`, `anything://`)
 * never. Plain e-mail addresses and phone numbers are not links here.
 *
 * Platforms link more than `https://` URLs: bare hosts (`evil-pay.com/x`)
 * at any depth, `www.` forms, links glued to the word before. So each form
 * is searched for anywhere, after folding what can hide one: full-width
 * forms, the dots IDNA reads as dots and invisible format characters. Hosts
 * are compared in their ASCII (punycode) form, in lower case, without one
 * leading `www.` or trailing dots. When unsure, a token counts as a link
 * nobody vouched for: a false alarm only sends the draft to a person. A bare
 * host counts only when it ends in a top-level domain, so dotted
 * abbreviations and file names (`Sig.ra`, `P.IVA`, `report.pdf`) are not
 * links. The search is the one the email engine uses for its own link guard.
 */

/** What the brand vouches for. */
export interface LinkAllowlist {
  /** Domains allowed with every subdomain: `allowedLinkDomains` and the platform's own. */
  domains: string[]
  /** Hosts allowed exactly: those the answering context links to. */
  hosts: Set<string>
  /** E-mail addresses allowed exactly (lower case), from the answering context. */
  addresses: Set<string>
  /** Phone numbers, as digits (see `phoneDigits`). */
  phones: string[]
}

export type FoundLink =
  | { kind: 'url', value: string, host: string | null, query: string }
  | { kind: 'mailto', value: string, addresses: Array<{ address: string | null, host: string | null }> }
  | { kind: 'tel', value: string, digits: string }
  | { kind: 'scheme', value: string, scheme: string }

/** At most this many refused hosts are kept for one draft. */
export const maxForeignLinkHosts = 20

/**
 * Well-known URL shorteners and redirectors: a link through one hides where
 * it leads, so it is never sent automatically.
 */
export const urlShorteners: readonly string[] = ['adf.ly', 'amzn.eu', 'amzn.to', 'bit.do', 'bit.ly', 'bitly.com', 'bl.ink', 'buff.ly', 'clck.ru', 'cutt.ly',
  'dlvr.it', 'fb.me', 'goo.gl', 'ift.tt', 'is.gd', 'lnkd.in', 'ow.ly', 'qr.ae', 'rb.gy', 'rebrand.ly', 's.id', 'short.io', 'shorte.st', 'shorturl.at',
  'soo.gd', 'surl.li', 't.co', 't.ly', 'tiny.cc', 'tinyurl.com', 'tr.im', 'trib.al', 'u.to', 'urlz.fr', 'v.gd', 'x.co']

/** The platform's own domains, allowed with their subdomains in answers on its channels. */
export const platformDomains: Record<Platform, readonly string[]> = {
  meta: ['facebook.com', 'fb.com', 'fb.watch', 'messenger.com', 'm.me', 'instagram.com'],
  instagram: ['instagram.com', 'ig.me'],
  youtube: ['youtube.com', 'youtu.be'],
  whatsapp: ['whatsapp.com'],
  tiktok: ['tiktok.com'],
  x: ['x.com', 'twitter.com'],
  linkedin: ['linkedin.com'],
  threads: ['threads.net', 'threads.com'],
  pinterest: ['pinterest.com'],
  reddit: ['reddit.com'],
  bluesky: ['bsky.app'],
  telegram: ['t.me', 'telegram.me'],
  google_business: ['google.com', 'g.page', 'maps.app.goo.gl'],
}

/** Schemes a platform or phone may make clickable without `//`; any scheme followed by `//` counts too. */
const clickableSchemes = new Set(['mailto', 'tel', 'sms', 'smsto', 'mms', 'callto', 'facetime', 'facetime-audio', 'sip', 'sips', 'skype', 'javascript',
  'vbscript', 'data', 'file', 'blob', 'intent', 'market', 'geo', 'magnet', 'bitcoin', 'whatsapp', 'tg', 'viber'])

/** Characters that end a link in plain text. */
const stop = String.raw`\s<>"'’\x60`
/** A link longer than this is not compared: it counts as one nobody vouched for. */
const maxLink = 2_000
/** The rest of a link from where it starts, one character past the longest compared. */
const run = new RegExp(`[^${stop}]{1,${maxLink + 1}}`, 'uy')
/** Every `http:` or `https:` wherever it starts, also inside another link. */
const urlStart = /https?:/giu
/** Any other scheme: letters, then a colon and no space. Not after a dot (`host:port`) or inside a longer scheme. */
const otherScheme = /(?<![a-z0-9+.-])([a-z][a-z0-9+-]*):(?=\S)/giu
/** The number of a `tel:` link, spaces and separators included. */
const telNumber = /[+\d][\d\s()./-]{0,40}/uy
/** A phone number in the brand's own text: six digits or more, maybe with separators. */
const phoneInText = /\+?\d[\d\s()./-]{4,30}\d/gu
/** An e-mail address: the usual local-part characters (from the start of their run), `@`, then a host-like run. */
const email = /(?<![\p{L}\p{M}\p{N}._%+'!#$&*=?^\x60{|}~/-])([\p{L}\p{M}\p{N}._%+'!#$&*=?^\x60{|}~/-]+)@([\p{L}\p{M}\p{N}_](?:[\p{L}\p{M}\p{N}_.-]*[\p{L}\p{M}\p{N}_])?)/gu
/**
 * A host of two labels or more whose last label is letters (or punycode),
 * then a port and a path, maybe. It starts where a run of label characters
 * does, so it is the longest host there is. Labels and hosts are bounded as
 * in DNS (63 characters, 127 labels), which also keeps the search linear.
 */
const domain = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])(?:[\p{L}\p{M}\p{N}_](?:[\p{L}\p{M}\p{N}_-]{0,61}[\p{L}\p{M}\p{N}_])?\.){1,126}(?:[\p{L}\p{M}]{2,63}|xn--[a-z0-9-]{1,59})(?![\p{L}\p{M}\p{N}_-])(?::\d{1,5})?(?:[/?#][^${stop}]*)?`, 'giu')
/**
 * The top-level domains a bare host may end in: the IANA root zone list
 * (version 2026102900, https://data.iana.org/TLD/tlds-alpha-by-domain.txt), in
 * lower case, plus the names reserved for tests and examples (RFC 2606).
 */
const topLevelDomains = new Set(`
aaa aarp abb abbott abbvie abc able abogado abudhabi ac academy accenture accountant accountants aco actor ad
ads adult ae aeg aero aetna af afl africa ag agakhan agency ai aig airbus airforce airtel akdn al alibaba
alipay allfinanz allstate ally alsace alstom am amazon americanexpress americanfamily amex amfam amica
amsterdam analytics android anquan anz ao aol apartments app apple aq aquarelle ar arab aramco archi army arpa
art arte as asda asia associates at athleta attorney au auction audi audible audio auspost author auto autos
aw aws ax axa az azure ba baby baidu banamex band bank bar barcelona barclaycard barclays barefoot bargains
baseball basketball bauhaus bayern bb bbc bbt bbva bcg bcn bd be beats beauty beer berlin best bestbuy bet bf
bg bh bharti bi bible bid bike bing bingo bio biz bj black blackfriday blockbuster blog bloomberg blue bm bms
bmw bn bnpparibas bo boats boehringer bofa bom bond boo book booking bosch bostik boston bot boutique box br
bradesco bridgestone broadway broker brother brussels bs bt build builders business buy buzz bv bw by bz bzh
ca cab cafe cal call calvinklein cam camera camp canon capetown capital capitalone car caravan cards care
career careers cars casa case cash casino cat catering catholic cba cbn cbre cc cd center ceo cern cf cfa cfd
cg ch chanel channel charity chase chat cheap chintai christmas chrome church ci cipriani circle cisco citadel
citi citic city ck cl claims cleaning click clinic clinique clothing cloud club clubmed cm cn co coach codes
coffee college cologne com commbank community company compare computer comsec condos construction consulting
contact contractors cooking cool coop corsica country coupon coupons courses cpa cr credit creditcard
creditunion cricket crown crs cruise cruises cu cuisinella cv cw cx cy cymru cyou cz dad dance data date
dating datsun day dclk dds de deal dealer deals degree delivery dell deloitte delta democrat dental dentist
desi design dev dhl diamonds diet digital direct directory discount discover dish diy dj dk dm dnp do docs
doctor dog domains dot download drive dtv dubai dupont durban dvag dvr dz earth eat ec eco edeka edu education
ee eg email emerck energy engineer engineering enterprises epson equipment er ericsson erni es esq estate et
eu eurovision eus events example exchange expert exposed express extraspace fage fail fairwinds faith family
fan fans farm farmers fashion fast fedex feedback ferrari ferrero fi fidelity fido film final finance
financial fire firestone firmdale fish fishing fit fitness fj fk flickr flights flir florist flowers fly fm fo
foo food football ford forex forsale forum foundation fox fr free fresenius frl frogans frontier ftr fujitsu
fun fund furniture futbol fyi ga gal gallery gallo gallup game games gap garden gay gb gbiz gd gdn ge gea gent
genting george gf gg ggee gh gi gift gifts gives giving gl glass gle global globo gm gmail gmbh gmo gmx gn
godaddy gold goldpoint golf goodyear goog google gop got gov gp gq gr grainger graphics gratis green gripe
grocery group gs gt gu gucci guge guide guitars guru gw gy hair hamburg hangout haus hbo hdfc hdfcbank health
healthcare help here hermes hiphop hisamitsu hitachi hiv hk hkt hm hn hockey holdings holiday homedepot
homegoods homes homesense honda horse hospital host hosting hot hotels hotmail house how hr hsbc ht hu hughes
hyatt hyundai ibm icbc ice icu id ie ieee ifm ikano il im imamat imdb immo immobilien in inc industries
infiniti info ing ink institute insurance insure int international intuit invalid investments io ipiranga iq
ir irish is ismaili ist istanbul it itau itv jaguar java jcb je jeep jetzt jewelry jio jll jm jmp jnj jo jobs
joburg jot joy jp jpmorgan jprs juegos kaufen kddi ke kerryhotels kerryproperties kfh kg kh ki kia kids kim
kindle kitchen kiwi km kn koeln komatsu kosher kp kpmg kpn kr krd kred kuokgroup kw ky kyoto kz la lacaixa
lamborghini lamer land landrover lanxess lasalle lat latino latrobe law lawyer lb lc lds lease leclerc lefrak
legal lego lexus lgbt li lidl life lifeinsurance lifestyle lighting like lilly limited limo lincoln link live
living lk llc llp loan loans localhost locker locus lol london lotte lotto love lpl lplfinancial lr ls lt ltd
ltda lu lundbeck luxe luxury lv ly ma madrid maif maison makeup man management mango map market marketing
markets marriott marshalls mattel mba mc mckinsey md me med media meet melbourne meme memorial men menu merck
merckmsd mg mh miami microsoft mil mini mint mit mitsubishi mk ml mlb mls mm mma mn mo mobi mobile moda moe
moi mom monash money monster mormon mortgage moscow moto motorcycles mov movie mp mq mr ms msd mt mtn mtr mu
museum music mv mw mx my mz na nab nagoya name navy nba nc ne nec net netbank netflix network neustar new news
next nextdirect nexus nf nfl ng ngo nhk ni nico nike nikon ninja nissan nissay nl no nokia norton now nowruz
nowtv np nr nra nrw ntt nu nyc nz obi observer office okinawa olayan olayangroup ollo om omega one ong onl
online ooo open oracle orange org organic origins osaka otsuka ott ovh pa page panasonic paris pars partners
parts party pay pccw pe pet pf pfizer pg ph pharmacy phd philips phone photo photography photos physio pics
pictet pictures pid pin ping pink pioneer pizza pk pl place play playstation plumbing plus pm pn pnc pohl
poker politie porn post pr praxi press prime pro prod productions prof progressive promo properties property
protection pru prudential ps pt pub pw pwc py qa qpon quebec quest racing radio re read realestate realtor
realty recipes red redumbrella rehab reise reisen reit reliance ren rent rentals repair report republican rest
restaurant review reviews rexroth rich richardli ricoh ril rio rip ro rocks rodeo rogers room rs rsvp ru rugby
ruhr run rw rwe ryukyu sa saarland safe safety sakura sale salon samsclub samsung sandvik sandvikcoromant
sanofi sap sarl sas save saxo sb sbi sbs sc scb schaeffler schmidt scholarships school schule schwarz science
scot sd se search seat secure security seek select sener services seven sew sex sexy sfr sg sh shangrila sharp
shell shia shiksha shoes shop shopping shouji show si silk sina singles site sj sk ski skin sky skype sl sling
sm smart smile sn sncf so soccer social softbank software sohu solar solutions song sony soy spa space sport
spot sr srl ss st stada staples star statebank statefarm stc stcgroup stockholm storage store stream studio
study style su sucks supplies supply support surf surgery suzuki sv swatch swiss sx sy sydney systems sz tab
taipei talk taobao target tatamotors tatar tattoo tax taxi tc tci td tdk team tech technology tel temasek
tennis test teva tf tg th thd theater theatre tiaa tickets tienda tips tires tirol tj tjmaxx tjx tk tkmaxx tl
tm tmall tn to today tokyo tools top toray toshiba total tours town toyota toys tr trade trading training
travel travelers travelersinsurance trust trv tt tube tui tunes tushu tv tvs tw tz ua ubank ubs ug uk unicom
university uno uol ups us uy uz va vacations vana vanguard vc ve vegas ventures verisign versicherung vet vg
vi viajes video vig viking villas vin vip virgin visa vision viva vivo vlaanderen vn vodka volvo vote voting
voto voyage vu wales walmart walter wang wanggou watch watches weather weatherchannel web webcam weber website
wed wedding weibo weir wf whoswho wien wiki williamhill win windows wine winners wme woodside work works world
wow ws wtc wtf xbox xerox xihuan xin xn--11b4c3d xn--1ck2e1b xn--1qqw23a xn--2scrj9c xn--30rr7y xn--3bst00m
xn--3ds443g xn--3e0b707e xn--3hcrj9c xn--3pxu8k xn--42c2d9a xn--45br5cyl xn--45brj9c xn--45q11c xn--4dbrk0ce
xn--4gbrim xn--54b7fta0cc xn--55qw42g xn--55qx5d xn--5su34j936bgsg xn--5tzm5g xn--6frz82g xn--6qq986b3xl
xn--80adxhks xn--80ao21a xn--80aqecdr1a xn--80asehdb xn--80aswg xn--8y0a063a xn--90a3ac xn--90ae xn--90ais
xn--9dbq2a xn--9et52u xn--9krt00a xn--b4w605ferd xn--bck1b9a5dre4c xn--c1avg xn--c2br7g xn--cck2b3b
xn--cckwcxetd xn--cg4bki xn--clchc0ea0b2g2a9gcd xn--czr694b xn--czrs0t xn--czru2d xn--d1acj3b xn--d1alf
xn--e1a4c xn--eckvdtc9d xn--efvy88h xn--fct429k xn--fhbei xn--fiq228c5hs xn--fiq64b xn--fiqs8s xn--fiqz9s
xn--fjq720a xn--flw351e xn--fpcrj9c3d xn--fzc2c9e2c xn--fzys8d69uvgm xn--g2xx48c xn--gckr3f0f xn--gecrj9c
xn--gk3at1e xn--h2breg3eve xn--h2brj9c xn--h2brj9c8c xn--hxt814e xn--i1b6b1a6a2e xn--imr513n xn--io0a7i
xn--j1aef xn--j1amh xn--j6w193g xn--jlq480n2rg xn--jvr189m xn--kcrx77d1x4a xn--kprw13d xn--kpry57d xn--kput3i
xn--l1acc xn--lgbbat1ad8j xn--mgb9awbf xn--mgba3a3ejt xn--mgba3a4f16a xn--mgba7c0bbn0a xn--mgbaam7a8h
xn--mgbab2bd xn--mgbah1a3hjkrd xn--mgbai9azgqp6j xn--mgbayh7gpa xn--mgbbh1a xn--mgbbh1a71e xn--mgbc0a9azcg
xn--mgbca7dzdo xn--mgbcpq6gpa1a xn--mgberp4a5d4ar xn--mgbgu82a xn--mgbi4ecexp xn--mgbpl2fh xn--mgbt3dhd
xn--mgbtx2b xn--mgbx4cd0ab xn--mix891f xn--mk1bu44c xn--mxtq1m xn--ngbc5azd xn--ngbe9e0a xn--ngbrx xn--node
xn--nqv7f xn--nqv7fs00ema xn--nyqy26a xn--o3cw4h xn--ogbpf8fl xn--otu796d xn--p1acf xn--p1ai xn--pgbs0dh
xn--pssy2u xn--q7ce6a xn--q9jyb4c xn--qcka1pmc xn--qxa6a xn--qxam xn--rhqv96g xn--rovu88b xn--rvc1e0am3e
xn--s9brj9c xn--ses554g xn--t60b56a xn--tckwe xn--tiq49xqyj xn--unup4y xn--vermgensberater-ctb
xn--vermgensberatung-pwb xn--vhquv xn--vuq861b xn--w4r85el8fhu5dnra xn--w4rs40l xn--wgbh1c xn--wgbl6a
xn--xhq521b xn--xkc2al3hye2a xn--xkc2dl3a5ee0h xn--y9a3aq xn--yfro4i67o xn--ygbi2ammx xn--zfr164b xxx xyz
yachts yahoo yamaxun yandex ye yodobashi yoga yokohama you youtube yt yun za zappos zara zero zip zm zone
zuerich zw
`.split(/\s+/u).filter(Boolean))
/** What closes a sentence or a bracket after a link, never part of it. */
const closing = new Set('.,;:!?\'"’”»)]}>*_~')
/** A host as allowed in the settings: ASCII labels, the last letters or punycode. */
const validDomain = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/u

/** Folds what can hide a link from the search; the draft itself is sent as written. */
function fold(text: string) {
  return text.normalize('NFKC').replace(/[。．｡]/gu, '.').replace(/\p{Cf}/gu, '')
}

function trimClosing(value: string) {
  let end = value.length
  while (end > 0 && closing.has(value[end - 1]!)) end--
  return value.slice(0, end)
}

/** The link that starts at `start`, without the punctuation after it. One longer than `maxLink` is cut there, untrimmed, so it is refused. */
function tokenAt(text: string, start: number) {
  run.lastIndex = start
  const value = run.exec(text)?.[0] ?? ''
  return value.length > maxLink ? value : trimClosing(value)
}

/** A `mailto:` link ends at whitespace, brackets and double quotes; an apostrophe inside it (a subject like `l'ordine`) is part of the link. */
const mailtoRun = new RegExp(`[^${String.raw`\s<>"\x60`}]{1,${maxLink + 1}}`, 'uy')

/** The `mailto:` link that starts at `start`: the whole query is read before the guard looks at its fields, so an apostrophe cannot end it early. */
function mailtoTokenAt(text: string, start: number) {
  mailtoRun.lastIndex = start
  let value = mailtoRun.exec(text)?.[0] ?? ''
  // A literal quote, angle bracket or backtick ends the link above, but the fields right after it can still reach a
  // lenient client (also after a closed quote, and one delimiter run after another): read them too, so a foreign cc or
  // bcc is refused.
  while (value.length <= maxLink) {
    const next = /^(?:[<>"\x60]+|"[^"\s]*"|\x60[^\x60\s]*\x60|<[^>\s]*>)[?&][^\s<>"\x60]*/u
      .exec(text.slice(start + value.length, start + maxLink + 2))
    if (!next) break
    value += next[0]
  }
  return value.length > maxLink ? value : trimClosing(value)
}

/** `text` with the ranges replaced by spaces, so the next search does not find them again. */
function blank(text: string, ranges: Array<[number, number]>) {
  if (!ranges.length) return text
  const parts: string[] = []
  let at = 0
  for (const [start, length] of ranges.sort((left, right) => left[0] - right[0])) {
    if (start + length <= at) continue
    const from = Math.max(start, at)
    parts.push(text.slice(at, from), ' '.repeat(start + length - from))
    at = start + length
  }
  parts.push(text.slice(at))
  return parts.join('')
}

/** A hostname as compared: no trailing dots, one leading `www.` dropped (the URL parser already lowered it and made it ASCII). */
const comparedHost = (hostname: string) => hostname.replace(/\.+$/u, '').replace(/^www\.(?=.+\.)/u, '')

/** The host (as compared) and the query and fragment of an http(s) link; null when it is not one with a host. */
function parseUrl(value: string): { host: string, query: string } | null {
  let url: URL
  try {
    url = new URL(/^https?:/iu.test(value) ? value : `http://${value}`)
  } catch {
    return null
  }
  if (!/^https?:$/u.test(url.protocol) || !url.hostname) return null
  return { host: comparedHost(url.hostname), query: `${url.search}${url.hash}` }
}

function urlLink(value: string): FoundLink {
  const parsed = value.length > maxLink ? null : parseUrl(value)
  return { kind: 'url', value, host: parsed?.host ?? null, query: parsed?.query ?? '' }
}

/** A query or fragment as a site would read it: percent-decoded, `+` as a space. */
function decoded(value: string) {
  return percentDecoded(value.replace(/\+/gu, ' '))
}

function percentDecoded(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    // One malformed `%` must not hide the valid escapes around it. Each run of escapes is decoded leniently, as
    // URLSearchParams does: invalid UTF-8 becomes U+FFFD instead of leaving the whole run encoded.
    return value.replace(/(?:%[0-9A-Fa-f]{2})+/gu, run =>
      new TextDecoder().decode(Uint8Array.from(run.slice(1).split('%'), hex => Number.parseInt(hex, 16))))
  }
}

/** One whole address: a dot-atom or a quoted local part (RFC 5321), `@`, then a host-like run, and nothing else. */
const wholeAddress = /^(?:([\p{L}\p{M}\p{N}._%+'!#$&*=?^\x60{|}~/-]+)|"((?:[^"\\]|\\.)*)")@([\p{L}\p{M}\p{N}_](?:[\p{L}\p{M}\p{N}_.-]*[\p{L}\p{M}\p{N}_])?)$/u
/** An RFC 2047 encoded-word, which some mail clients (Thunderbird) decode a second time in a recipient. */
const encodedWord = /=\?[^?\s]+\?[bqBQ]\?[^?\s]*\?=/u

/**
 * The addresses of a `mailto:` link (recipients, and every header field in its query), each with its domain as compared.
 * Read as a mail client does (RFC 6068): fields are split first, then decoded each on its own, `+` as itself. `#` is
 * not a separator: Thunderbird reads the fields after it. A recipient list is split at every `,` and `;`, quoted or
 * not. A recipient that is not exactly one readable address has no address and no host, so the link is refused; a
 * quoted local part may carry no list or address syntax, and a recipient a client may decode again is refused too.
 */
function mailtoAddresses(value: string) {
  const compared = (local: string, domain: string) => {
    const parsed = parseUrl(domain)
    const host = parsed && !parsed.query ? parsed.host : null
    return { address: `${local.toLowerCase()}@${host ?? domain.toLowerCase()}`, host }
  }
  const loose = (part: string) => [...part.matchAll(email)].map(match => compared(match[1]!, match[2]!))
  const rest = value.slice('mailto:'.length)
  const queryAt = rest.indexOf('?')
  const to = queryAt < 0 ? rest : rest.slice(0, queryAt)
  const query = queryAt < 0 ? '' : rest.slice(queryAt + 1)
  const fields = [['to', to], ...query.split('&').map((field) => {
    const at = field.indexOf('=')
    return at < 0 ? [field, ''] : [field.slice(0, at), field.slice(at + 1)]
  })]
  const addresses: Array<{ address: string | null, host: string | null }> = []
  for (const [name, raw] of fields) {
    const decodedName = fold(percentDecoded(name!))
    // A field name may carry an address itself (`?cc%3Dx@evil.com`).
    for (const part of decodedName.split(/[?&=,;\s]+/u)) addresses.push(...loose(part))
    const text = fold(percentDecoded(raw!))
    if (!['to', 'cc', 'bcc'].includes(decodedName.trim().toLowerCase())) {
      for (const part of text.split(/[?&=,;\s]+/u)) addresses.push(...loose(part))
      continue
    }
    for (const item of text.split(/[,;]/u)) {
      const trimmed = item.trim()
      if (!trimmed) continue
      const whole = wholeAddress.exec(trimmed)
      const readable = whole && (whole[1] !== undefined || /^[\p{L}\p{M}\p{N}._%+'!#$&*=?^\x60{|}~/@-]*$/u.test(whole[2]!))
        && percentDecoded(trimmed) === trimmed && !encodedWord.test(trimmed)
      if (readable) addresses.push(compared(whole[1] ?? whole[2]!, whole[3]!))
      // The addresses inside are kept only to name their hosts; the link is refused whatever they are.
      else addresses.push(...loose(trimmed), { address: null, host: null })
    }
  }
  return addresses
}

/** A phone number as compared: its digits, without a leading international `00`. */
export function phoneDigits(value: string) {
  return value.replace(/\D/gu, '').replace(/^00/u, '')
}

/** The same number: equal digits, or one is the other with a country code of up to three digits in front. Six digits at least. */
function samePhone(left: string, right: string) {
  const [short, long] = left.length <= right.length ? [left, right] : [right, left]
  return short.length >= 6 && long.endsWith(short) && long.length - short.length <= 3
}

/**
 * Every link in a text, in the order of the search: http(s) URLs, other
 * clickable schemes, then bare hosts. E-mail addresses are skipped, but
 * their domains are never taken for bare hosts.
 */
export function findLinks(input: string): FoundLink[] {
  return find(input).links
}

function find(input: string) {
  // Characters that only turn into a link-ending one after NFKC (´, ¨, ＂, ＜, ｀) are read as an apostrophe first:
  // a mailto: link would otherwise end there and its fields after them would not be checked.
  const text = fold(input.replace(/[^\s<>"\x60]/gu, char => /[\s<>"\x60]/u.test(char.normalize('NFKC')) ? '’' : char))
  const links: FoundLink[] = []
  const emails: string[] = []
  // URLs first, each `http(s):` on its own; the other forms are searched with them blanked out.
  const urls: Array<[number, number]> = []
  for (const match of text.matchAll(urlStart)) {
    const value = tokenAt(text, match.index)
    if (value.length <= match[0].length) continue
    links.push(urlLink(value))
    urls.push([match.index, value.length])
  }
  const withoutUrls = blank(text, urls)
  const schemes: Array<[number, number]> = []
  let schemeEnd = 0
  // Schemes are searched in the text with its URLs, so a URL right after `mailto:` does not hide the link;
  // a scheme inside a URL is left to that URL's query.
  for (const match of text.matchAll(otherScheme)) {
    const scheme = match[1]!.toLowerCase()
    if (scheme === 'http' || scheme === 'https' || match.index < schemeEnd) continue
    if (urls.some(([start, length]) => match.index >= start && match.index < start + length)) continue
    const after = match.index + match[0].length
    if (!clickableSchemes.has(scheme) && !withoutUrls.startsWith('//', after)) continue
    let value: string
    if (scheme === 'tel') {
      telNumber.lastIndex = after
      value = `${match[0]}${(telNumber.exec(withoutUrls)?.[0] ?? '').replace(/\D+$/u, '')}`
      links.push({ kind: 'tel', value, digits: phoneDigits(value.slice(match[0].length)) })
    } else {
      // A URL in a `mailto:` body must not hide the fields after it, nor may an apostrophe in its query: read the whole link from the text.
      value = (scheme === 'mailto' ? mailtoTokenAt(text, match.index) : tokenAt(withoutUrls, match.index)) || match[0]
      links.push(scheme === 'mailto' ? { kind: 'mailto', value, addresses: mailtoAddresses(value) } : { kind: 'scheme', value, scheme })
    }
    schemes.push([match.index, value.length])
    schemeEnd = match.index + value.length
  }
  const withoutSchemes = blank(withoutUrls, schemes)
  const addresses: Array<[number, number]> = []
  for (const match of withoutSchemes.matchAll(email)) {
    emails.push(`${match[1]!.toLowerCase()}@${parseUrl(match[2]!)?.host ?? match[2]!.toLowerCase()}`)
    addresses.push([match.index, match[0].length])
  }
  for (const match of blank(withoutSchemes, addresses).matchAll(domain)) {
    const value = trimClosing(match[0])
    // A dotted word is a bare host only when it ends in a top-level domain; one that does not parse stays a link, refused.
    const host = parseUrl(value)?.host
    if (host && !topLevelDomains.has(host.slice(host.lastIndexOf('.') + 1))) continue
    links.push(urlLink(value))
  }
  return { links, emails }
}

/**
 * A domain as `allowedLinkDomains` keeps it: lower case, ASCII (punycode),
 * without a scheme, path, port, leading `*.` or `www.`, or trailing dots.
 * Null when it is not a domain name of two labels or more.
 */
export function normalizeDomain(value: string): string | null {
  const input = fold(value).trim().replace(/^\*\./u, '')
  if (/^[a-z][a-z0-9+.-]*:/iu.test(input) && !/^https?:\/\//iu.test(input)) return null
  if (/^(?:https?:\/\/)?[^/?#]*@/iu.test(input)) return null
  const host = parseUrl(input)?.host
  return host && validDomain.test(host) ? host : null
}

const within = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`)

/** Whether links to `host` are the brand's: never a shortener; a listed domain or one of its subdomains, or a host the context links to. */
export function hostAllowed(host: string, allowlist: LinkAllowlist) {
  if (urlShorteners.some(shortener => within(host, shortener))) return false
  return allowlist.domains.some(domain => within(host, domain)) || allowlist.hosts.has(host)
}

/**
 * What the brand vouches for: `domains` (`allowedLinkDomains`) and the
 * platform's own domains with their subdomains, the hosts and addresses the
 * brand's own `texts` (its answering context) link to or name, and the
 * phone numbers in `phones` (`allowedPhoneNumbers`) and in those texts.
 */
export function linkAllowlist(input: { platform: Platform | null, domains: string[], phones: string[], texts: string[] }): LinkAllowlist {
  const allowlist: LinkAllowlist = { domains: [...input.domains, ...input.platform ? platformDomains[input.platform] : []], hosts: new Set(),
    addresses: new Set(), phones: input.phones.map(phoneDigits) }
  for (const text of input.texts) {
    const { links, emails } = find(text)
    for (const link of links) {
      if (link.kind === 'url' && link.host) allowlist.hosts.add(link.host)
      if (link.kind === 'mailto') for (const item of link.addresses) if (item.address) allowlist.addresses.add(item.address)
      if (link.kind === 'tel' && link.digits) allowlist.phones.push(link.digits)
    }
    for (const address of emails) allowlist.addresses.add(address)
    for (const match of fold(text).matchAll(phoneInText)) allowlist.phones.push(phoneDigits(match[0]))
  }
  return allowlist
}

/**
 * The hosts of the links in `text` that are not the brand's, each once, in
 * the order found, at most `maxForeignLinkHosts`; empty when every link is
 * allowed. A link with no host to show (`tel:`, `javascript:`, a URL that
 * does not parse, a `mailto:` without an address) is named by its scheme
 * and a colon. An allowed link must carry no other link in its query or
 * fragment (two levels down; deeper is refused). Never a path or a query.
 */
export function foreignLinkHosts(text: string, allowlist: LinkAllowlist): string[] {
  const hosts = new Set<string>()
  collect(text, allowlist, 0, hosts)
  return [...hosts].slice(0, maxForeignLinkHosts)
}

const maxDepth = 2

function collect(text: string, allowlist: LinkAllowlist, depth: number, hosts: Set<string>) {
  for (const link of findLinks(text)) {
    if (link.kind === 'scheme') hosts.add(`${link.scheme}:`)
    else if (link.kind === 'tel') {
      if (!allowlist.phones.some(phone => samePhone(phone, link.digits))) hosts.add('tel:')
    } else if (link.kind === 'mailto') {
      if (!link.addresses.length) {
        hosts.add('mailto:')
        continue
      }
      for (const item of link.addresses) {
        if (!(item.address && allowlist.addresses.has(item.address)) && !(item.host && hostAllowed(item.host, allowlist))) hosts.add(item.host ?? 'mailto:')
      }
      if (link.value.length > maxLink) {
        hosts.add('mailto:')
        continue
      }
      const rest = decoded(link.value.slice('mailto:'.length))
      const queryAt = rest.search(/[?#]/u)
      if (queryAt < 0) continue
      if (depth >= maxDepth) hosts.add(link.addresses[0]!.host ?? 'mailto:')
      // `rest` is already decoded once, as a mail client decodes a mailto header field once: do not decode it again.
      else collect(rest.slice(queryAt + 1), allowlist, depth + 1, hosts)
    } else if (!link.host) hosts.add(/^https:/iu.test(link.value) ? 'https:' : 'http:')
    else if (!hostAllowed(link.host, allowlist)) hosts.add(link.host)
    else if (link.query) {
      // Allowed: whatever its query or fragment points to must be allowed too.
      if (depth >= maxDepth) hosts.add(link.host)
      else collect(decoded(link.query), allowlist, depth + 1, hosts)
    }
  }
}

/** A tenant's allowlist for answers on a channel of `platform`: its settings, its answering context and the platform's own domains. */
export function brandLinkAllowlist(settings: Pick<AnsweringSettings, 'allowedLinkDomains' | 'allowedPhoneNumbers' | 'replyContext'>,
  context: AnsweringContextEntry[], platform: Platform | null) {
  return linkAllowlist({ platform, domains: settings.allowedLinkDomains, phones: settings.allowedPhoneNumbers,
    texts: [settings.replyContext, ...context.map(entry => entry.body)] })
}
