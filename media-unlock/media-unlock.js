/*
 * media-unlock.js — Stash Tile：流媒体解锁检测
 *
 * 测试逻辑移植自 MediaUnlockTest (https://github.com/HsukqiLee/MediaUnlockTest)
 * 的 Go 实现（pkg/providers/*.go）。全部为 HTTP(S) 请求，无原始 socket，可完整移植。
 *
 * 用法（由一个覆写里的多个 Tile 共用本脚本，通过 argument 区分服务）：
 *   argument: '{"service":"netflix"}'  → 只测 Netflix，返回单服务 Tile
 *   argument 为空 / 服务名无效          → 测全部服务，返回合并 Tile
 *
 * 每个服务 Tile：解锁=绿色背景，未解锁(或封禁)=红色背景，超时/异常=灰色；
 * content 显示解锁地区。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36'

const REQ_TIMEOUT = 8 // 单次 HTTP 请求超时（秒）
const SERVICE_TIMEOUT = 12000 // 单个服务整体超时（毫秒）

const COLOR_OK = '#34C759'
const COLOR_NO = '#FF3B30'
const COLOR_ERR = '#8E8E93'

/* -------------------------------------------------------------------------- */
/* HTTP 辅助                                                                   */
/* -------------------------------------------------------------------------- */

function request(method, opts) {
  return new Promise((resolve, reject) => {
    const o = Object.assign({ timeout: REQ_TIMEOUT }, opts)
    o.headers = Object.assign({ 'User-Agent': UA }, opts.headers || {})
    const cb = (err, resp, data) => {
      if (err) {
        reject(err)
        return
      }
      resolve({
        status: resp ? resp.status : 0,
        headers: (resp && resp.headers) || {},
        body: data == null ? '' : String(data),
      })
    }
    switch (method) {
      case 'POST':
        $httpClient.post(o, cb)
        break
      case 'PUT':
        $httpClient.put(o, cb)
        break
      default:
        $httpClient.get(o, cb)
    }
  })
}

const GET = (o) => request('GET', typeof o === 'string' ? { url: o } : o)
const POST = (o) => request('POST', o)

function header(headers, name) {
  const lower = name.toLowerCase()
  for (const k in headers) {
    if (k.toLowerCase() === lower) return headers[k]
  }
  return undefined
}

function traceLoc(body) {
  const m = body.match(/(?:^|\n)loc=([^\n]+)/)
  return m ? m[1].trim() : ''
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ])
}

/* -------------------------------------------------------------------------- */
/* 各服务测试：返回 { ok: Bool, region: String, note: String }                 */
/* -------------------------------------------------------------------------- */

// Netflix —— 移植 Netflix.go NetflixRegion
async function testNetflix() {
  const [r1, r2] = await Promise.all([
    GET({ url: 'https://www.netflix.com/title/81280792', 'auto-redirect': false }),
    GET({ url: 'https://www.netflix.com/title/70143836', 'auto-redirect': false }),
  ])
  const ok = (s) => s === 200 || s === 301 || s === 302

  if (r1.status === 404 && r2.status === 404) return { ok: false, note: '仅原创' }
  if (r1.status === 403 && r2.status === 403) return { ok: false, note: 'IP 被封' }
  if (!(ok(r1.status) || ok(r2.status))) return { ok: false }

  const r3 = await GET({ url: 'https://www.netflix.com/title/80018499', 'auto-redirect': false })
  const loc = header(r3.headers, 'location') || header(r3.headers, 'x-originating-url')
  if (!loc) return { ok: true, region: 'US' }
  const parts = loc.split('/')
  let region = (parts[3] || '').split('-')[0]
  if (!region || region === 'title') region = 'US'
  return { ok: true, region: region.toUpperCase() }
}

// Disney+ —— 移植 DisneyPlus.go 的多步流程
async function testDisneyPlus() {
  const AUTH =
    'Bearer ZGlzbmV5JmJyb3dzZXImMS4wLjA.Cu56AgSfBTDag5NiRA81oLHkDZfu5L3CKadnefEAY84'
  const RAW =
    'ZGlzbmV5JmJyb3dzZXImMS4wLjA.Cu56AgSfBTDag5NiRA81oLHkDZfu5L3CKadnefEAY84'

  const r1 = await POST({
    url: 'https://disney.api.edge.bamgrid.com/devices',
    headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceFamily: 'browser',
      applicationRuntime: 'chrome',
      deviceProfile: 'windows',
      attributes: {},
    }),
  })
  if (r1.body.includes('403 ERROR')) return { ok: false }
  let assertion
  try {
    assertion = JSON.parse(r1.body).assertion
  } catch (e) {
    return { ok: false }
  }
  if (!assertion) return { ok: false }

  const tokenBody =
    'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&latitude=0&longitude=0&platform=browser&subject_token=' +
    assertion +
    '&subject_token_type=urn%3Abamtech%3Aparams%3Aoauth%3Atoken-type%3Adevice'
  const r2 = await POST({
    url: 'https://disney.api.edge.bamgrid.com/token',
    headers: { authorization: RAW, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenBody,
  })
  if (r2.status === 403 || r2.body.includes('forbidden-location')) return { ok: false }
  let refreshToken
  try {
    refreshToken = JSON.parse(r2.body).refresh_token
  } catch (e) {
    return { ok: false }
  }
  if (!refreshToken) return { ok: false }

  const r3 = await GET({ url: 'https://www.disneyplus.com', 'auto-redirect': true })
  const finalLoc = header(r3.headers, 'location') || ''
  if (/\/preview|\/unavailable/.test(finalLoc)) return { ok: false }

  const gql = {
    query:
      'mutation refreshToken($input: RefreshTokenInput!) {\n            refreshToken(refreshToken: $input) {\n                activeSession {\n                    sessionId\n                }\n            }\n        }',
    variables: { input: { refreshToken } },
  }
  const r4 = await POST({
    url: 'https://disney.api.edge.bamgrid.com/graph/v1/device/graphql',
    headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify(gql),
  })
  const cm = r4.body.match(/"countryCode"\s*:\s*"([^"]+)"/)
  const region = cm ? cm[1].toUpperCase() : ''
  if (!/"inSupportedLocation"\s*:\s*true/.test(r4.body)) return { ok: false, region }
  return { ok: true, region }
}

// YouTube Premium —— 移植 YouTube.go YoutubeRegion
async function testYouTube() {
  const cookie =
    'YSC=BiCUU3-5Gdk; CONSENT=YES+cb.20220301-11-p0.en+FX+700; GPS=1; VISITOR_INFO1_LIVE=4VwPMkB7W5A; SOCS=CAISOAgDEitib3FfaWRlbnRpdHlmcm9udGVuZHVpc2VydmVyXzIwMjQwNTIxLjA3X3AxGgV6aC1DTiACGgYIgNTEsgY; PREF=f7=4000&tz=Asia.Shanghai&f4=4000000'
  const r = await GET({
    url: 'https://www.youtube.com/premium',
    headers: { Cookie: cookie },
    'auto-redirect': true,
  })
  if (r.status !== 200) return { ok: false }
  const s = r.body
  if (s.includes('www.google.cn')) return { ok: false, region: 'CN', note: '仅中国' }
  if (s.includes('Premium is not available in your country')) return { ok: false }
  const m = s.match(/"countryCode":"(.*?)"/)
  if (m) return { ok: true, region: m[1].toUpperCase() }
  if (s.includes('premiumPurchaseButton') || s.includes('manageSubscriptionButton')) {
    return { ok: true, region: 'US' }
  }
  return { ok: false }
}

// YouTube 主站 —— 主站可达性 + 出口地区（区别于上面的 Premium 解锁检测）
// youtube.com 首页的 ytcfg 内嵌 "INNERTUBE_CONTEXT_GL":"XX"（或 "GL":"XX"），
// 该值取自请求出口 IP 的地理位置，即当前出口所属地区。
async function testYouTubeMain() {
  let r
  try {
    r = await GET({ url: 'https://www.youtube.com/', 'auto-redirect': true })
  } catch (e) {
    // 连接被重置 / DNS 污染 / 超时：主站不可达
    return { ok: false, note: '无法连接' }
  }
  const s = r.body || ''
  if (/www\.google\.cn/.test(s)) return { ok: false, region: 'CN', note: '仅中国' }
  if (r.status === 403) return { ok: false, note: 'IP 被封' }
  if (r.status !== 200) return { ok: false, note: r.status ? 'HTTP ' + r.status : '无法访问' }
  const m =
    s.match(/"INNERTUBE_CONTEXT_GL"\s*:\s*"([A-Za-z]{2})"/) ||
    s.match(/"GL"\s*:\s*"([A-Za-z]{2})"/)
  if (m) return { ok: true, region: m[1].toUpperCase() }
  // 200 但页面里没有地区标记：返回了异常页 / 被中间人替换
  return { ok: false, note: '页面异常' }
}

// Spotify —— 移植 Spotify.go
async function testSpotify() {
  const body =
    'birth_day=11&birth_month=11&birth_year=2000&collect_personal_info=undefined&creation_flow=&creation_point=https%3A%2F%2Fwww.spotify.com%2Fhk-en%2F&displayname=Gay%20Lord&gender=male&iagree=1&key=a1e486e2729f46d6bb368d6b2bcda326&platform=www&referrer=&send-email=0&thirdpartyemail=0&identifier_token=AgE6YTvEzkReHNfJpO114514'
  const r = await POST({
    url: 'https://spclient.wg.spotify.com/signup/public/v1/account',
    headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en' },
    body,
  })
  if (r.status === 403) return { ok: false, note: 'IP 被封' }
  let j
  try {
    j = JSON.parse(r.body)
  } catch (e) {
    return { ok: false }
  }
  if (j.status === 320) return { ok: false }
  if (j.status === 311 && j.is_country_launched) {
    return { ok: true, region: (j.country || '').toUpperCase() }
  }
  return { ok: false }
}

// ChatGPT —— 移植 ChatGPT.go
const GPT_COUNTRIES =
  'AL DZ AD AO AG AR AM AU AT AZ BS BD BB BE BZ BJ BT BA BW BR BG BF CV CA CL CO KM CR HR CY DK DJ DM DO EC SV EE FJ FI FR GA GM GE DE GH GR GD GT GN GW GY HT HN HU IS IN ID IQ IE IL IT JM JP JO KZ KE KI KW KG LV LB LS LR LI LT LU MG MW MY MV ML MT MH MR MU MX MC MN ME MA MZ MM NA NR NP NL NZ NI NE NG MK NO OM PK PW PA PG PE PH PL PT QA RO RW KN LC VC WS SM ST SN RS SC SL SG SK SI SB ZA ES LK SR SE CH TH TG TO TT TN TR TV UG AE US UY VU ZM BO BN CG CZ VA FM MD PS KR TW TZ TL GB AQ'.split(
    ' '
  )

async function testChatGPT() {
  const trace = await GET('https://chatgpt.com/cdn-cgi/trace')
  const loc = traceLoc(trace.body)
  const r = await GET('https://chatgpt.com')
  if (r.body.includes('VPN')) return { ok: false, note: 'VPN 被封锁' }
  if (r.status === 429) return { ok: false, region: loc, note: '429 限流' }
  if (loc === 'T1') return { ok: true, region: 'TOR' }
  if (GPT_COUNTRIES.includes(loc)) return { ok: true, region: loc }
  return { ok: false, region: loc }
}

// Claude —— 移植 Claude.go
const CLAUDE_COUNTRIES =
  'AL DZ AD AO AG AR AM AU AT AZ BS BH BD BB BE BZ BJ BT BO BA BW BR BN BG BF BI CV KH CM CA TD CL CO KM CG CR CI HR CY CZ DK DJ DM DO EC EG SV GQ EE SZ FJ FI FR GA GM GE DE GH GR GD GT GN GW GY HT HN HU IS IN ID IQ IE IL IT JM JP JO KZ KE KI KW KG LA LV LB LS LR LI LT LU MG MW MY MV MT MH MR MU MX FM MD MC MN ME MA MZ NA NR NP NL NZ NE NG MK NO OM PK PW PS PA PG PY PE PH PL PT QA RO RW KN LC VC WS SM ST SA SN RS SC SL SG SK SI SB ZA KR ES LK SR SE CH TW TJ TZ TH TL TG TO TT TN TR TM TV UG UA AE GB US UY UZ VU VA VN ZM ZW'.split(
    ' '
  )

async function testClaude() {
  const trace = await GET('https://claude.ai/cdn-cgi/trace')
  const loc = traceLoc(trace.body)
  if (loc === 'T1') return { ok: true, region: 'TOR' }
  if (CLAUDE_COUNTRIES.includes(loc)) return { ok: true, region: loc }
  return { ok: false, region: loc }
}

// TikTok —— 移植 TikTok.go
// 注意：不受支持的地区 /explore 会 302 跳到 /hk/about 等页面，
// 跟随跳转后页面里会带一个误导性的 "region"，因此必须不跟随跳转（与 Go 默认行为一致）。
async function testTikTok() {
  const r = await GET({ url: 'https://www.tiktok.com/explore', 'auto-redirect': false })
  const s = r.body
  if (s.includes('https://www.tiktok.com/hk/notfound')) {
    return { ok: false, region: 'HK', note: '仅香港' }
  }
  const loc = header(r.headers, 'location') || ''
  if (/\/hk\//.test(loc)) return { ok: false, region: 'HK', note: '仅香港' }
  // 实测坑：页面里 "region":"..." 有多个来源，宽松匹配会先命中机房字段——
  //   "region":"sg-tiktok"（mssdk 上报分组）、"region":"ALISG"（阿里云 IDC），
  // 真正的用户地区是 app-context 里的严格两字母大写码（如 "region":"US"）。
  // 因此把上游的 (\w+) 收紧为 [A-Z]{2}，含小写/连字符的机房字段不会误配。
  const m = s.match(/"region":"([A-Z]{2})"/)
  if (m) return { ok: true, region: m[1].toUpperCase() }
  return { ok: false }
}

/* -------------------------------------------------------------------------- */
/* Gemini / X —— 本次新增（2026-11-27），逻辑来源见各函数注释                        */
/* -------------------------------------------------------------------------- */

// Gemini —— 移植上游 Gemini.go
// 判断依据：带 SOCS+NID Cookie 请求 gemini.google.com，页面内嵌
// `...,2,1,200,"CHN"` 形式的三位国家码（实测代理出口返回 CHN），转两位码后
// 必须在支持名单内才算解锁；403=IP 被封，302=被重定向视为未解锁。
const GEMINI_COUNTRIES =
  'AX AL DZ AS AD AO AI AQ AG AR AM AW AU AT AZ BH BD BB BE BZ BJ BM BT BO BA BW BR IO VG BN BG BF BI CV KH CM CA BQ KY CF TD CL CX CC CO KM CK CR CI HR CW CZ CD DK DJ DM DO EC EG SV GQ ER EE SZ ET FK FO FJ FI FR GF PF TF GA GE DE GH GI GR GL GD GP GU GT GG GN GW GY HT HM HN HU IS IN ID IQ IE IM IL IT JM JP JE JO KZ KE KI XK KW KG LA LV LB LS LR LY LI LT LU MG MW MY MV ML MT MH MQ MR MU YT MX FM MD MC MN ME MS MA MZ MM NA NR NP NL NC NZ NI NE NG NU NF MK MP NO OM PK PW PS PA PG PY PE PH PN PL PT PR QA CY CG RE RO RW BL SH KN LC MF PM VC WS SM ST SA SN RS SC SL SG SX SK SI SB SO ZA GS KR SS ES LK SD SR SJ SE CH TW TJ TZ TH BS GM TL TG TK TO TT TN TR TM TC TV VI UG UA AE GB US UM UY UZ VU VA VE VN WF EH YE ZM ZW'.split(' ')

// 三位国家码 → 两位国家码映射，自动生成自上游 core/country.go，勿手改
const THREE_TO_TWO = {
  AND: 'AD', ARE: 'AE', AFG: 'AF', ATG: 'AG', AIA: 'AI',
  ALB: 'AL', ARM: 'AM', AGO: 'AO', ATA: 'AQ', ARG: 'AR',
  ASM: 'AS', AUT: 'AT', AUS: 'AU', ABW: 'AW', ALA: 'AX',
  AZE: 'AZ', BIH: 'BA', BRB: 'BB', BGD: 'BD', BEL: 'BE',
  BFA: 'BF', BGR: 'BG', BHR: 'BH', BDI: 'BI', BEN: 'BJ',
  BLM: 'BL', BMU: 'BM', BRN: 'BN', BOL: 'BO', BES: 'BQ',
  BRA: 'BR', BHS: 'BS', BTN: 'BT', BVT: 'BV', BWA: 'BW',
  BLR: 'BY', BLZ: 'BZ', CAN: 'CA', CCK: 'CC', COD: 'CD',
  CAF: 'CF', COG: 'CG', CHE: 'CH', CIV: 'CI', COK: 'CK',
  CHL: 'CL', CMR: 'CM', CHN: 'CN', COL: 'CO', CRI: 'CR',
  CUB: 'CU', CPV: 'CV', CUW: 'CW', CXR: 'CX', CYP: 'CY',
  CZE: 'CZ', DEU: 'DE', DJI: 'DJ', DNK: 'DK', DMA: 'DM',
  DOM: 'DO', DZA: 'DZ', ECU: 'EC', EST: 'EE', EGY: 'EG',
  ESH: 'EH', ERI: 'ER', ESP: 'ES', ETH: 'ET', FIN: 'FI',
  FJI: 'FJ', FLK: 'FK', FSM: 'FM', FRO: 'FO', FRA: 'FR',
  GAB: 'GA', GBR: 'GB', GRD: 'GD', GEO: 'GE', GUF: 'GF',
  GGY: 'GG', GHA: 'GH', GIB: 'GI', GRL: 'GL', GMB: 'GM',
  GIN: 'GN', GLP: 'GP', GNQ: 'GQ', GRC: 'GR', SGS: 'GS',
  GTM: 'GT', GUM: 'GU', GNB: 'GW', GUY: 'GY', HKG: 'HK',
  HMD: 'HM', HND: 'HN', HRV: 'HR', HTI: 'HT', HUN: 'HU',
  IDN: 'ID', IRL: 'IE', ISR: 'IL', IMN: 'IM', IND: 'IN',
  IOT: 'IO', IRQ: 'IQ', IRN: 'IR', ISL: 'IS', ITA: 'IT',
  JEY: 'JE', JAM: 'JM', JOR: 'JO', JPN: 'JP', KEN: 'KE',
  KGZ: 'KG', KHM: 'KH', KIR: 'KI', COM: 'KM', KNA: 'KN',
  PRK: 'KP', KOR: 'KR', KWT: 'KW', CYM: 'KY', KAZ: 'KZ',
  LAO: 'LA', LBN: 'LB', LCA: 'LC', LIE: 'LI', LKA: 'LK',
  LBR: 'LR', LSO: 'LS', LTU: 'LT', LUX: 'LU', LVA: 'LV',
  LBY: 'LY', MAR: 'MA', MCO: 'MC', MDA: 'MD', MNE: 'ME',
  MAF: 'MF', MDG: 'MG', MHL: 'MH', MKD: 'MK', MLI: 'ML',
  MMR: 'MM', MNG: 'MN', MAC: 'MO', MNP: 'MP', MTQ: 'MQ',
  MRT: 'MR', MSR: 'MS', MLT: 'MT', MUS: 'MU', MDV: 'MV',
  MWI: 'MW', MEX: 'MX', MYS: 'MY', MOZ: 'MZ', NAM: 'NA',
  NCL: 'NC', NER: 'NE', NFK: 'NF', NGA: 'NG', NIC: 'NI',
  NLD: 'NL', NOR: 'NO', NPL: 'NP', NRU: 'NR', NIU: 'NU',
  NZL: 'NZ', OMN: 'OM', PAN: 'PA', PER: 'PE', PYF: 'PF',
  PNG: 'PG', PHL: 'PH', PAK: 'PK', POL: 'PL', SPM: 'PM',
  PCN: 'PN', PRI: 'PR', PSE: 'PS', PRT: 'PT', PLW: 'PW',
  PRY: 'PY', QAT: 'QA', REU: 'RE', ROU: 'RO', SRB: 'RS',
  RUS: 'RU', RWA: 'RW', SAU: 'SA', SLB: 'SB', SYC: 'SC',
  SDN: 'SD', SWE: 'SE', SGP: 'SG', SHN: 'SH', SVN: 'SI',
  SJM: 'SJ', SVK: 'SK', SLE: 'SL', SMR: 'SM', SEN: 'SN',
  SOM: 'SO', SUR: 'SR', SSD: 'SS', STP: 'ST', SLV: 'SV',
  SXM: 'SX', SYR: 'SY', SWZ: 'SZ', TCA: 'TC', TCD: 'TD',
  ATF: 'TF', TGO: 'TG', THA: 'TH', TJK: 'TJ', TKL: 'TK',
  TLS: 'TL', TKM: 'TM', TUN: 'TN', TON: 'TO', TUR: 'TR',
  TTO: 'TT', TUV: 'TV', TWN: 'TW', TZA: 'TZ', UKR: 'UA',
  UGA: 'UG', UMI: 'UM', USA: 'US', URY: 'UY', UZB: 'UZ',
  VAT: 'VA', VCT: 'VC', VEN: 'VE', VGB: 'VG', VIR: 'VI',
  VNM: 'VN', VUT: 'VU', WLF: 'WF', WSM: 'WS', YEM: 'YE',
  MYT: 'YT', ZAF: 'ZA', ZMB: 'ZM', ZWE: 'ZW',
}

async function testGemini() {
  // Cookie 与上游保持一致：SOCS 跳过同意弹窗，NID 触发 Google 在页面里写入地区码
  const cookie =
    'SOCS=CAISOAgeEitib3FfaWRlbnRpdHlmcm9udGVuZHVpc2VydmVyXzIwMjQwODExLjA4X3AwGgV6aC1DTiACGgYIgOfvtQY; NID=516=I_1jljreYQcLJzkCvUL8k6eIiBqaC8_mkGLq8XaPbFdY2MMgL9re9rZw7NC9scKoZJyI3pzxTfTqhklea0KVsKRKeRMyl-TOLZgzpb_rqoL2vH7J2_5Wlef7KTXVuLfArRqcGeFWF4OZ6HBfQqu7BQc_YiFfiXshUK1bAp19DZQOQ_nmzgacv-HSMnOG6wPOJsBD7qNXmf4IuQ; __Secure-ENID=delete'
  const r = await GET({ url: 'https://gemini.google.com/?hl=en', headers: { Cookie: cookie } })
  if (r.status === 403) return { ok: false, note: 'IP 被封' }
  if (r.status === 302) return { ok: false, note: '被重定向' }
  const m = r.body.match(/,2,1,200,"([A-Z]{3})"/)
  if (!m) return { ok: false, note: '页面异常' }
  const two = THREE_TO_TWO[m[1]]
  if (!two) return { ok: false, note: '未知地区 ' + m[1] }
  if (!GEMINI_COUNTRIES.includes(two)) return { ok: false, region: two, note: '不支持 ' + two }
  return { ok: true, region: two }
}

// X (Twitter) —— 对齐上游 X.go（2026-11-27 实机探测校准）：
// x.com 托管在 Cloudflare 后面，/cdn-cgi/trace 返回 loc=<出口国家>（实测 loc=SG）。
// 封锁国（CN/IR/MM/KP/RU/TM）、主页是否被 403/WAF 拦截。只报 trace 地区不查
// 名单会把 CN 出口也标成绿色，属于漏判。
const X_RESTRICTED = 'CN IR MM KP RU TM'.split(' ')

async function testX() {
  const trace = await GET('https://x.com/cdn-cgi/trace')
  const loc = traceLoc(trace.body)
  if (!loc) return { ok: false, note: 'trace 异常' }
  const r = await GET('https://x.com/')
  if (r.status === 403) return { ok: false, region: loc, note: 'IP 被封' }
  if (r.status !== 200) return { ok: false, region: loc, note: 'HTTP ' + r.status }
  if (X_RESTRICTED.includes(loc)) return { ok: false, region: loc, note: '受限·' + loc }
  return { ok: true, region: loc }
}

/* -------------------------------------------------------------------------- */
/* 服务登记表                                                                  */
/* -------------------------------------------------------------------------- */

const SERVICES = {
  netflix: { name: 'Netflix', icon: 'play.tv.fill', test: testNetflix },
  disney: { name: 'Disney+', icon: 'sparkles', test: testDisneyPlus },
  youtube: { name: 'YouTube Premium', icon: 'play.rectangle.fill', test: testYouTube },
  'youtube-main': { name: 'YouTube 主站', icon: 'globe', test: testYouTubeMain },
  spotify: { name: 'Spotify', icon: 'music.note', test: testSpotify },
  chatgpt: { name: 'ChatGPT', icon: 'bubble.left.and.bubble.right.fill', test: testChatGPT },
  claude: { name: 'Claude', icon: 'text.bubble.fill', test: testClaude },
  tiktok: { name: 'TikTok', icon: 'play.square.stack', test: testTikTok },
  gemini: { name: 'Gemini', icon: 'wand.and.stars', test: testGemini },
  x: { name: 'X (Twitter)', icon: 'message.fill', test: testX },
}

/* -------------------------------------------------------------------------- */
/* 服务选择：优先 argument，其次用脚本名（provider key，如 media-netflix）兜底  */
/* -------------------------------------------------------------------------- */

function resolveServiceKey() {
  // 1) Tile 的 argument：{"service":"netflix"}
  try {
    const o = $argument ? JSON.parse($argument) : null
    if (o && o.service) return String(o.service).toLowerCase()
  } catch (e) {
    /* ignore */
  }
  // 2) 脚本名兜底：media-netflix -> netflix、media-youtube-main -> youtube-main
  try {
    const n = String($script && $script.name ? $script.name : '')
    const m = n.match(/media[-_](.+)$/i)
    if (m) return m[1].toLowerCase()
  } catch (e) {
    /* ignore */
  }
  return null
}

/* -------------------------------------------------------------------------- */
/* 主流程                                                                      */
/* -------------------------------------------------------------------------- */

function runService(meta) {
  return withTimeout(meta.test(), SERVICE_TIMEOUT).then(
    (r) => ({ ok: !!(r && r.ok), region: (r && r.region) || '', note: (r && r.note) || '' }),
    () => ({ error: true })
  )
}

;(async () => {
  const key = resolveServiceKey()

  // ---- 单服务模式：一个 Tile 一个服务 ----
  if (key && SERVICES[key]) {
    const meta = SERVICES[key]
    const res = await runService(meta)
    let content, bg
    if (res.error) {
      content = '检测失败'
      bg = COLOR_ERR
    } else if (res.ok) {
      content = res.region || '已解锁'
      bg = COLOR_OK
    } else {
      content = res.note || '未解锁'
      bg = COLOR_NO
    }
    $done({ title: meta.name, content, icon: meta.icon, backgroundColor: bg })
    return
  }

  // ---- 合并模式（无法确定服务时的回退）----
  const keys = Object.keys(SERVICES)
  const results = await Promise.all(keys.map((k) => runService(SERVICES[k])))
  const lines = keys.map((k, i) => {
    const r = results[i]
    const dot = r.error ? '⚪️' : r.ok ? '🟢' : '🔴'
    let tail = r.ok ? r.region : r.note || ''
    if (r.error) tail = '检测失败'
    return `${dot} ${SERVICES[k].name}${tail ? ' ➟ ' + tail : ''}`
  })
  const okCount = results.filter((r) => r.ok).length
  $done({
    title: `流媒体解锁 ${okCount}/${keys.length}`,
    content: lines.join('\n'),
    icon: 'play.tv.fill',
    backgroundColor:
      okCount === keys.length ? COLOR_OK : okCount === 0 ? COLOR_NO : COLOR_ERR,
  })
})()
