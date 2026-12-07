/**
 * 阶跃星辰（StepFun）Step Plan 协议层（纯函数，零依赖）。
 *
 * 背景：阶跃没有公开「套餐 Credit 余额」API。本模块复刻控制台的内部 RPC：
 *   1) account.stepfun.com  PassportService/RegisterDevice   → Set-Cookie: Oasis-Token/Oasis-Webid（匿名设备 token）
 *   2) account.stepfun.com  PassportService/SignInByPassword → 用户 token（activated:true，~30min）
 *   3) platform.stepfun.com /api/<devcenter FQN>/<Method>    → GetStepPlanStatus / QueryStepPlanRateLimit / QueryStepPlanUsages
 * 关键实测结论：登录凭据**必须**经 Cookie 通道送回（oasis-token 头通道一律 "token is illegal"）。
 *
 * 2026-09-24 实测补记（真发一次登录测得，非推断）：
 *   - cookie 通道 Oasis-Token 长度 ~656，JSON 体 accessToken.raw 长度 ~344，**两者不是同一个 token**，
 *     但 JWT exp 与 accessToken.duration 三者完全一致：**都是 1800 秒 = 30 分钟**。
 *     → 30 分钟这个寿命是平台事实，不是保守估计；也确实没有"更长的那个 token"可捡。
 *   - refresh_token 有效期 30 天（JWT exp = 720 小时），**但它不是续期凭据**——
 *     真正的换发端点是 stepRefreshUrl()（见下），凭据走 Cookie 而非请求体
 *     （响应里那个 refreshToken 是轮换产物，服务端自己维护）。
 *
 * 传输为 grpc-web：请求体 = [0x00 | u32be len | protobuf message]；
 * 响应含数据帧（flag 0x00）与 trailer 帧（flag 0x80，"grpc-status: N\r\ngRPC-message: ..."）。
 * 网关对 content-type: application/grpc-web+proto 接受二进制帧（application/json 直传则按帧读原始字节）。
 *
 * protobuf wire 字段号（自平台前端 bundle 反解，2026-09 实测）：
 *   SignInByPasswordRequest  { 1 username:string, 2 password:string }
 *   AccessToken              { 1 raw:string, 2 duration:int64 }
 *   SignInByPasswordResponse { 1 access_token:AccessToken, 2 refresh_token:RefreshToken }
 *   RegisterDeviceResponse   { 1 access_token, 2 refresh_token, 3 device{2 deviceID} }
 *   GetStepPlanStatusResponse{ 1 status:enum, 2 desc:string, 3 subscription, 4 agreement, 5 plan_definition, 6 can_resign:bool }
 *   UserPlanSubscription     { 1 plan_type:enum, 2 name:string, 3 status:enum, 5 activated_at, 6 expired_at, 7 auto_renew:bool, 8 plan_id }
 *   QueryStepPlanRateLimitResponse { 1 status, 2 desc, 3 five_hour_usage_left_rate, 5 weekly_usage_left_rate,
 *                                    11 plan_credit_rate_limit { 1 subscription_credit_left_rate, 2 subscription_credit_reset_time,
 *                                                               3 topup_credit_left_rate, 4 credit_buckets[] } }
 *   PlanCreditBucket         { 1 type:enum, 2 credit_total:int64, 3 credit_residual:int64, 4 expire_at, 5 next_reset_at }
 *   QueryStepPlanUsagesResponse{ 1 status, 2 desc, 3 records[]{ 1 from_time, 2 to_time, 3 model_id, 4 calls, 5 credit_consumed }, 4 total }
 */

import { jwtPayload } from './common.js'

// ---------------------------------------------------------------- protobuf 最小编解码

/** 无符号 varint → Buffer */
function varintBytes(n) {
  const out = []
  let v = typeof n === 'bigint' ? n : BigInt(Math.trunc(n))
  if (v < 0n) v = 0n
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return Buffer.from(out)
}

/** 读 varint（int64 安全）：返回 [值, 新位置]；溢出截断为 Number */
function readVarint(buf, p) {
  let result = 0n
  let shift = 0n
  let i = p
  for (;;) {
    if (i >= buf.length) return [null, i]
    const b = buf[i++]
    result |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) break
    shift += 7n
    if (shift > 70n) return [null, i] // 恶意长 varint
  }
  const num = Number(result & 0xffffffffffffffffn)
  return [num, i]
}

/** length-delimited 字段（tag: 字段号 << 3 | 2） */
function pbString(fieldNo, str) {
  const s = Buffer.from(String(str), 'utf8')
  return Buffer.concat([Buffer.from([(fieldNo << 3) | 2]), varintBytes(s.length), s])
}

/** varint 字段（tag: 字段号 << 3 | 0） */
function pbVarint(fieldNo, num) {
  const n = Number(num) || 0
  return Buffer.concat([Buffer.from([(fieldNo << 3) | 0]), varintBytes(n < 0 ? 0 : Math.trunc(n))])
}

/** 嵌套消息字段 */
function pbMessage(fieldNo, inner) {
  return Buffer.concat([Buffer.from([(fieldNo << 3) | 2]), varintBytes(inner.length), inner])
}

/** 解一条消息为 [{no, wt, val}]；wt=2 → Buffer，wt=0 → Number；遇未知 wiretype 即停（防御） */
function pbDecode(buf) {
  const out = []
  let i = 0
  while (i < buf.length) {
    const [key, p2] = readVarint(buf, i)
    if (key === null) break
    i = p2
    const no = Number(key) >> 3
    const wt = Number(key) & 7
    if (wt === 2) {
      const [len, p3] = readVarint(buf, i)
      if (len === null || p3 + len > buf.length) break
      out.push({ no, wt, val: buf.slice(p3, p3 + len) })
      i = p3 + len
    } else if (wt === 0) {
      const [v, p3] = readVarint(buf, i)
      if (v === null) break
      out.push({ no, wt, val: v })
      i = p3
    } else if (wt === 5) {
      if (i + 4 > buf.length) break
      out.push({ no, wt, val: buf.readUInt32LE(i) })
      i += 4
    } else if (wt === 1) {
      if (i + 8 > buf.length) break
      out.push({ no, wt, val: Number(buf.readBigUInt64LE(i)) })
      i += 8
    } else break
  }
  return out
}

/** 取某字段（首个匹配）；wiretype2 时可选递归解码 */
function pbField(fields, no) {
  const f = fields.find((x) => x.no === no)
  return f ? f.val : undefined
}
function pbStr(fields, no) {
  const v = pbField(fields, no)
  return Buffer.isBuffer(v) ? v.toString('utf8') : (typeof v === 'number' ? v : null)
}
function pbNum(fields, no) {
  const v = pbField(fields, no)
  return typeof v === 'number' ? v : (Buffer.isBuffer(v) && v.length === 4 ? v.readUInt32LE(0) : null)
}
function pbSub(fields, no) {
  const v = pbField(fields, no)
  return Buffer.isBuffer(v) ? pbDecode(v) : null
}
/** repeated 子消息（同字段号全部） */
function pbSubs(fields, no) {
  return fields.filter((x) => x.no === no && Buffer.isBuffer(x.val)).map((x) => pbDecode(x.val))
}

// ---------------------------------------------------------------- grpc-web 帧

/** protobuf message → grpc-web 数据帧 */
function encodeFrame(msg) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(msg.length, 0)
  return Buffer.concat([Buffer.from([0]), len, msg])
}

/**
 * 解析 grpc-web 响应字节 → { data: 解码字段|null, grpcStatus:number|null, grpcMessage:string }
 * trailer 帧 flag 高位为 1（0x80/0x88）；HTTP 头里的 grpc-status 作兜底由调用方处理，
 * 此函数额外返回 bodyTrailerStatus。
 */
function parseGrpcWeb(buf) {
  let data = null
  let trailer = ''
  let i = 0
  while (i + 5 <= buf.length) {
    const flag = buf[i]
    const len = buf.readUInt32BE(i + 1)
    if (len < 0 || i + 5 + len > buf.length) break
    const chunk = buf.slice(i + 5, i + 5 + len)
    i += 5 + len
    if ((flag & 0x80) !== 0) trailer += chunk.toString('utf8')
    else if (data === null) data = chunk
  }
  let grpcStatus = null
  let grpcMessage = ''
  for (const line of trailer.split(/\r?\n/)) {
    const m = line.match(/^grpc-(status|message):\s*(.*)$/i)
    if (!m) continue
    if (m[1].toLowerCase() === 'status') grpcStatus = Number(m[2])
    else { try { grpcMessage = decodeURIComponent(m[2]) } catch { grpcMessage = m[2] } }
  }
  return { data: data === null ? null : pbDecode(data), grpcStatus, grpcMessage, dataRaw: data }
}

// ---------------------------------------------------------------- 请求编码
// 【已弃用·2026-09】密码登录已改 JSON 通道（见 index.js stepLogin）：官方前端本就是
// application/json，这些 grpc-web 帧编码是协议考古遗物，仅保留供 passport 万一回退时用。

/** [已弃用] SignInByPassword 请求帧（现走 JSON：{username,password}） */
function encodeSignInByPassword(username, password) {
  return encodeFrame(Buffer.concat([pbString(1, username), pbString(2, password)]))
}

/** [已弃用] RegisterDevice 请求帧（现走 JSON 空体 {}） */
function encodeRegisterDevice() {
  return encodeFrame(Buffer.alloc(0))
}

/** QueryStepPlanUsagesRequest：{1 start_time, 2 to_time, 3 page, 4 page_size, 5 granular_hour} */
function encodeQueryUsages({ startTime, toTime, page = 1, pageSize = 100, granularHour = 0 } = {}) {
  const parts = []
  if (startTime != null) parts.push(pbVarint(1, startTime))
  if (toTime != null) parts.push(pbVarint(2, toTime))
  parts.push(pbVarint(3, page), pbVarint(4, pageSize), pbVarint(5, granularHour))
  return encodeFrame(Buffer.concat(parts))
}

/** 解析登录响应（SignIn/RegisterDevice 通用外层：1=access_token{1 raw,2 duration}，2=refresh_token{1 raw}） */
function parseAuthResponse(fields) {
  const at = pbSub(fields || [], 1)
  const rt = pbSub(fields || [], 2)
  return {
    accessToken: at ? { raw: pbStr(at, 1), duration: pbNum(at, 2) } : null,
    refreshToken: rt ? { raw: pbStr(rt, 1) } : null,
  }
}

/** RegisterDevice 完整解析（附 device.deviceID，供 webid 记忆） */
function parseRegisterDeviceResponse(fields) {
  const base = parseAuthResponse(fields)
  const dev = pbSub(fields || [], 3)
  return { ...base, deviceId: dev ? pbStr(dev, 2) : null }
}

/** JWT claims（解不出返回 null）——身份核对用（解码口径见 common.js 的 jwtPayload）*/
function jwtClaims(token) {
  return jwtPayload(token)
}

/** JWT exp（秒）—— 惰性续命判定用；解不出返回 null */
function jwtExpiry(token) {
  const claims = jwtClaims(token)
  return claims && typeof claims.exp === 'number' ? claims.exp : null
}

// ---------------------------------------------------------------- 响应归一

/**
 * GetStepPlanStatusResponse → 订阅摘要。
 * 任何字段缺失都降级为 null，绝不抛出（内部接口，字段随平台漂移）。
 * 通道形态（2026-09 CDP 抓包坐实）：devcenter 三个方法都是**同款 URL 的 JSON 接口**
 * （content-type: application/json，请求体 {} 或 camelCase JSON），返回体里的
 * `status:1` 才是成功——不是 protobuf 零值 0。曾用 grpc-web 帧硬发，网关只回
 * 200 空 body，白烧了一晚上。protobuf 字段号与 JSON 键名一一对应，bundle 没白挖。
 */
function jnum(v) {
  const x = typeof v === 'string' ? Number(v) : v
  return typeof x === 'number' && Number.isFinite(x) ? x : null
}
function jstr(v) { return typeof v === 'string' ? v : null }
function jobj(v) { return v && typeof v === 'object' ? v : null }
/**
 * proto bool 在 connect JSON 里序列化成 true/false（**不是** 1/0）；
 * 个别网关回 0/1 或 "1"/"true" 字符串，三种形态都认——否则默认徽标永不亮、
 * 已删除密钥（isDeleted:true）会过滤不掉而重新出现在列表里。
 */
function jbool(v) {
  return v === true || v === '1' || v === 'true' || v === 1
}

/**
 * `StepPlanBillingMode` 枚举（proto `GetStepPlanStatusResponse.billing_mode`，字段号 7）
 * → `'STANDARD'` / `'PEAK_VALLEY'` / `null`（未知，宁可不显示）。
 *
 * 平台 plan-subscribe 页那枚「波峰波谷计价」tag 的判据就是它：
 * `billing_mode === PEAK_VALLEY` 才画（STANDARD 什么都不画）。枚举定义抄自平台前端产物
 * （chunk 28300）：`{no:0 UNSPECIFIED}{no:1 STANDARD}{no:2 PEAK_VALLEY}`。
 *
 * **实测形态**：本网关把枚举回成**数字**（用户 Mini 订阅实测 `billing_mode: 2`），
 * 键名是 `snake_case`（与 `plan_definition` / `can_resign` 同一口径，无 camelCase 孪生键）。
 * 数字与字符串两种形态都认——平台若改成 connect 默认的枚举名序列化，这里不用跟着改。
 * 认不出（0 / 缺字段 / 垃圾值）一律 null：面板**不猜**计价模式。
 */
function stepBillingModeOf(v) {
  if (v === 1) return 'STANDARD'
  if (v === 2) return 'PEAK_VALLEY'
  const s = typeof v === 'string' ? v.trim().toUpperCase() : ''
  if (s === '1' || s.endsWith('STANDARD')) return 'STANDARD'
  if (s === '2' || s.endsWith('PEAK_VALLEY')) return 'PEAK_VALLEY'
  return null
}

/** GetStepPlanStatusResponse(JSON) → 套餐摘要 */
function normalizeStepPlanStatus(json) {
  const j = jobj(json)
  if (j === null) return null
  const sub = jobj(j.subscription)
  const def = jobj(j.plan_definition)
  return {
    ok: j.status === 1, // JSON 通道：1=OK（实测），0 反而是"无数据"枚举
    desc: jstr(j.desc) || '',
    // 计价模式在**响应顶层**（不在 subscription 里，实测坐实）：1=标准、2=波峰波谷
    billingMode: stepBillingModeOf(j.billing_mode),
    tier: sub ? jstr(sub.name) : null, // 实测 "Mini"
    planType: sub ? jnum(sub.plan_type) : null,
    planStatus: sub ? jnum(sub.status) : null,
    activatedAt: sub ? jnum(sub.activated_at) : null,
    expireAt: sub ? jnum(sub.expired_at) : null,
    autoRenew: sub ? (sub.auto_renew === true || sub.auto_renew === 1) : null,
    planId: sub ? (jstr(sub.plan_id) ?? jnum(sub.plan_id)) : null,
    canResign: j.can_resign === true,
    priceCny: def ? jnum(def.price) : null, // 单位分（实测 "45600" = ¥456/年）
    durationDays: def ? jnum(def.duration_days) : null,
  }
}

/**
 * QueryStepPlanRateLimitResponse(JSON) → Credit 池摘要。
 * credit_buckets[].type：1=订阅月池（实测 total 4e8，residual 字符串大数）；2=加油包。
 * subscription_credit_left_rate 是 0~1 小数（实测 0.9782602）。
 */
function normalizeStepCredit(json) {
  const j = jobj(json)
  if (j === null) return null
  const pcl = jobj(j.plan_credit_rate_limit)
  if (pcl === null) return null
  const buckets = (Array.isArray(pcl.credit_buckets) ? pcl.credit_buckets : [])
    .map((b) => jobj(b))
    .filter((b) => b !== null)
    .map((b) => ({
      type: jnum(b.type),
      total: jnum(b.credit_total),
      residual: jnum(b.credit_residual),
      expireAt: jnum(b.expire_at),
      nextResetAt: jnum(b.next_reset_at),
    }))
  let total = 0
  let residual = 0
  let has = false
  for (const b of buckets) {
    if (b.total != null) { total += b.total; has = true }
    if (b.residual != null) { residual += b.residual; has = true }
  }
  const topup = buckets.find((b) => b.type === 2) || null
  return {
    ok: j.status === 1,
    desc: jstr(j.desc) || '',
    subscriptionLeftRate: jnum(pcl.subscription_credit_left_rate), // 0~1 小数
    subscriptionResetAt: jnum(pcl.subscription_credit_reset_time),
    topupLeftRate: jnum(pcl.topup_credit_left_rate),
    buckets,
    credits: has ? { total, residual, used: Math.max(0, total - residual) } : null,
    hasTopup: !!topup,
  }
}

/** QueryStepPlanUsagesResponse(JSON) → [{from,to,model,calls,credit}]
 * proto 字段名（bundle 挖证）：StepPlanUsageRecord{1 from_time,2 to_time,3 model_id,4 calls,5 credit_consumed}；
 * 键名防 camel/snake 双漂移。官方页面实证：from_time/to_time 是「毫秒」粒度
 * （如 1786118400000 = 当地日界 00:00），统一归一到秒，客户端按秒*1000 渲染。 */
function normalizeStepUsagePage(json) {
  const j = jobj(json)
  if (j === null) return { records: [], total: null }
  const toSec = (v) => {
    const x = jnum(v)
    // 0 / 负数都是「没有」的哨兵（平台常用 -1），一律 null：留成 0 或 -1 会被下游当成
    // 1970-01-01 / 1969-12-31 画进柱状图，和 stepTsToMs 同一口径。
    if (x === null || !(x > 0)) return null
    return x > 1e12 ? Math.floor(x / 1000) : x // >1e12 视为毫秒
  }
  const records = (Array.isArray(j.records) ? j.records : [])
    .map((r) => jobj(r))
    .filter((r) => r !== null)
    .map((r) => ({
      from: toSec(r.from_time ?? r.from ?? r.start_time),
      to: toSec(r.to_time ?? r.to ?? r.end_time),
      model: jstr(r.model_id ?? r.modelId) || '',
      calls: jnum(r.calls ?? r.total_calls ?? r.count),
      credit: jnum(r.credit_consumed ?? r.credit),
    }))
  return { records, total: jnum(j.total) }
}

function normalizeStepUsages(json) {
  return normalizeStepUsagePage(json).records
}

/**
 * 官方 GET /v1/accounts JSON → 预付费摘要（非 protobuf）。
 * 实测响应是 camelCase：{"type":"prepaid","balance":0,"totalCash":0,"totalVoucher":0}
 * ——不是 OpenAI 风格 snake_case，曾按 total_cash_balance 取键永远读出 null，教训。
 */
function normalizeStepAccounts(json) {
  if (!json || typeof json !== 'object') return null
  const num = (v) => {
    const x = typeof v === 'string' ? Number(v) : v
    return typeof x === 'number' && Number.isFinite(x) ? x : null
  }
  return {
    type: typeof json.type === 'string' ? json.type : null, // prepaid | postpaid
    balance: num(json.balance),
    totalCash: num(json.totalCash ?? json.total_cash_balance ?? json.total_cash),
    totalVoucher: num(json.totalVoucher ?? json.total_voucher_balance ?? json.total_voucher),
  }
}

/**
 * 控制台钱包 QueryAccountBalanceResponse(JSON，实测坐实) → 与官方 /v1/accounts 同形（元）。
 * {"voucher":"1396","payment":"0","balance":"1396","cost_yesterday":"0","cost_month":"0",
 *  "cost_total":"763","credit":"0","voucher_api":"1396","voucher_plan":"0"}
 * **金额字段单位是分**（对照 ListStepPlans price "9900"=¥99/月；用户实测口径纠正）：
 * balance=payment(现金)+voucher(赠送)；赠送再拆 API 券/套餐券。有浏览器会话就走这条
 * 免 key 通道，且信息比 /v1/accounts 更全（带消耗统计）。
 */
function normalizeStepWallet(json) {
  const j = jobj(json)
  if (j === null) return null
  const toYuan = (v) => { const x = jnum(v); return x === null ? null : x / 100 }
  return {
    type: 'prepaid',
    balance: toYuan(j.balance),
    totalCash: toYuan(j.payment),
    totalVoucher: toYuan(j.voucher),
    voucherApi: toYuan(j.voucher_api),
    voucherPlan: toYuan(j.voucher_plan),
    costYesterday: toYuan(j.cost_yesterday),
    costMonth: toYuan(j.cost_month),
    costTotal: toYuan(j.cost_total),
  }
}

/**
 * 控制台 UserInfo（同 devcenter 服务，2026-10 真发一次实测坐实，非推断）→ 归一用户资料。
 * 响应字段全在根上（无嵌套 user 对象）：
 * { status:1, desc:"", uid:"3809…112"(字符串), mobile:"182****25"(平台已打码), activated:true,
 *   company_user:false, company_info:null, approvedModels:[""], applyForModels:[""], payMode:0,
 *   hasPwd:1, mobileCC:"86", nickname:"ali", avatar_url:"https://…"(~103 字符 CDN 地址),
 *   real_name_status:2 }
 * 实名状态枚举——**只有 2=已实名是实测坐实**（该账号可用且返回 2）；0/1 按
 * 常见平台口径推断（0=未实名、1=审核中），未知数值不硬编语义，正文给「状态 N」
 * 让 tooltip 带原码：宁显中性，不撒谎。
 */
function normalizeStepProfile(json) {
  const j = jobj(json)
  if (j === null) return null
  if (typeof j.status === 'number' && j.status !== 1) return null
  // 头像只认 https——面板经 host 代理转发这张图，http 明文图一律不收。
  // 平台字段曾有 avatar_url / avatarUrl / avatar 三种形态；协议相对与站内相对地址统一补成 https。
  const rawAvatar = (jstr(j.avatar_url) || jstr(j.avatarUrl) || jstr(j.avatar) || '').trim()
  let avatarUrl = ''
  if (rawAvatar !== '') {
    try {
      const u = new URL(rawAvatar, STEP_PLATFORM_BASE + '/')
      if (u.protocol === 'https:') avatarUrl = u.toString()
    } catch { /* 脏地址按无头像处理 */ }
  }
  const code = typeof j.real_name_status === 'number' && Number.isFinite(j.real_name_status) ? j.real_name_status : null
  const RN_TEXT = { 0: '未实名', 1: '审核中', 2: '已实名' }
  const rnText = code === null ? null : (RN_TEXT[code] !== undefined ? RN_TEXT[code] : '状态 ' + code)
  return {
    uid: jstr(j.uid) || (typeof j.uid === 'number' && Number.isFinite(j.uid) ? String(j.uid) : null),
    nickname: (jstr(j.nickname) || '').trim(),
    mobile: jstr(j.mobile) || '', // 平台侧已打码，展示安全；仅作记录不单独渲染
    avatarUrl,
    realName: { code, text: rnText, verified: code === 2 },
    activated: j.activated === true,
  }
}

// ---------------------------------------------------------------- 胶囊仲裁（纯函数）

/**
 * 入口胶囊内容仲裁：provider 面板切换 → 胶囊跟随。
 * prefs.stepEntry = { takeover:true|false, mode:'auto'|'credits'|'balance' }
 * 返回 { provider:'step'|'tr', value, label } —— provider:'tr' 表示沿用基元现有胶囊。
 */
function pickStepEntryDisplay({ activeProvider, credit, account, prefs }) {
  const p = prefs || {}
  if (activeProvider !== 'step' || p.takeover === false) return { provider: 'tr' }
  // 与 client.js computeStepEntry 逐字同口径（非法 mode 归 auto、balance 用 Number.isFinite
  // 防 NaN 混入）——两份实现由 tests/step.spec.mjs 的同步用例表锁死，单边改动即红。
  const mode = p.mode === 'credits' || p.mode === 'balance' ? p.mode : 'auto'
  const credits = mode === 'auto' || mode === 'credits'
  const balance = mode === 'auto' || mode === 'balance'
  if (credits && credit && credit.credits && credit.credits.total > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((credit.credits.residual / credit.credits.total) * 1000) / 10))
    return { provider: 'step', label: '阶跃', value: pct + '%' }
  }
  if (balance && account && Number.isFinite(account.balance)) {
    return { provider: 'step', label: '阶跃', value: '¥' + account.balance.toFixed(2) }
  }
  return { provider: 'tr' } // 两者皆无 → 回落基元，不出现空胶囊
}

/**
 * 控制台「接口密钥」相关（2026-09 反解 platform.stepfun.com 前端 bundle 坐实）：
 * 服务就是 step.openapi.devcenter.Dashboard（与套餐查询同服务），方法：
 *   ListAccessKeys   Request{1 filter:bool,2 project_id}  Response{1 status,2 desc,3 accessKeys[],4 total}
 *   CreateAccessKey  Request{1 name,2 project_id}          Response{1 status,2 desc,3 keyInfo:AccessKey}
 *   DeleteAccessKey  Request{1 keyID}                      Response{1 status,2 desc}
 *   ModifyAccessKey  Request{1 keyID,2 name}               Response{1 status,2 desc}
 *   RefreshAccessKey Request{1 keyID}                      Response{1 status,2 desc}（轮换后重拉列表拿新值）
 * AccessKey{1 name,2 keyId:int64,3 accessKey,4 lastUsedAt:int64,5 createdAt:int64,
 *           6 isDefault,7 isDeleted,8 org_id,9 project_id,10 status}
 * int64 走 connect JSON 字符串通道；列表里 accessKey 是**完整值**（控制台前端也只在
 * 展示端掩码、复制端取全值）——host 掩码后才下发浏览器，完整值经 /stepfun/key 按需单取。
 */

/** 接口密钥上限（平台硬限「最多支持创建10个」，超限创建必失败，提前拦） */
const STEP_KEY_MAX = 10

/** 控制台同款掩码：前 6 + … + 后 6（短串退化为打点） */
function maskStepKey(s) {
  const v = typeof s === 'string' ? s : ''
  if (v === '') return ''
  if (v.length <= 6) return v
  if (v.length < 9) return v + '.'.repeat(v.length - 6)
  return v.slice(0, 6) + '...' + v.slice(-6)
}

/** int64 时间戳秒/毫秒双口径（>1e12 视为毫秒）→ ms；缺值 / 0 / **负数** → null
 *
 * 负数这一条不是洁癖：平台拿 `-1` 当「没有」的哨兵（基元那边 `end_time = -1` 是同一套写法，
 * 见 common.js 的 tsToMs 注释）。只判 `0` 的话 `-1` 会被乘成 `-1000`，密钥行渲染成
 * 「最近使用 12-31」、7 日 Credit 图给 1969 年立一根柱子——都是实测踩过的。 */
function stepTsToMs(v) {
  const x = jnum(v)
  if (x === null || !(x > 0)) return null
  return x > 1e12 ? x : x * 1000
}

/**
 * ListAccessKeysResponse(JSON) → 密钥摘要列表（掩码下发，完整值留 host）。
 * isDeleted=1 的平台侧删除标记由调用方过滤；残缺字段全部降级，绝不抛出。
 */
function normalizeStepKeys(json) {
  const j = jobj(json)
  if (j === null) return { ok: false, keys: [], total: 0 }
  const keys = (Array.isArray(j.accessKeys) ? j.accessKeys : [])
    .map((r) => jobj(r))
    .filter((r) => r !== null)
    .map((r) => {
      const idNum = jnum(r.keyId)
      return {
        keyId: jstr(r.keyId) !== null ? jstr(r.keyId) : (idNum !== null ? String(idNum) : ''),
        name: jstr(r.name) || '',
        masked: maskStepKey(jstr(r.accessKey) || ''),
        isDefault: jbool(r.isDefault),
        isDeleted: jbool(r.isDeleted),
        createdAt: stepTsToMs(r.createdAt),
        lastUsedAt: stepTsToMs(r.lastUsedAt),
      }
    })
  return { ok: j.status === 1, keys, total: jnum(j.total) !== null ? jnum(j.total) : keys.length }
}

// ---------------------------------------------------------------- 平台内部 RPC 端点（焊死）

/**
 * devcenter 仪表盘服务全名。2026-07 实测（用户控制台 F12 坐实）：
 *   https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/GetStepPlanStatus
 * 注意名字**没有** `Service` 后缀——按惯例猜名的 110 次全部 404，教训在此。
 * 同服务下另有 QueryStepPlanRateLimit（Credit 池）/ QueryStepPlanUsages（用量明细）/
 * ListStepPlans（在售档位）/ UserInfo（uid/mobile/nickname/avatar_url/real_name_status，
 * 2026-10 实测：字段全在根上，mobile 平台已打码，real_name_status=2 即已实名）。
 * 2026-09 CDP 抓包再坐实：这些是**JSON 接口**（application/json + 空对象体），
 * 与 account.stepfun.com 的 passport 登录（真 grpc-web）不是一套传输，别搞混。
 */
const STEP_DEV_SERVICE = 'step.openapi.devcenter.Dashboard'

// ---------------------------------------------------------------- 登录两步协议装配

const STEP_ACCOUNT_BASE = 'https://account.stepfun.com'
const STEP_PLATFORM_BASE = 'https://platform.stepfun.com'
/** 浏览器实测必需静态头 */
const STEP_OASIS_HEADERS = {
  'oasis-appid': '10300',
  'oasis-platform': 'web',
  'oasis-language': 'zh-CN',
}

/** 登录链第一步 URL */
function stepRegisterUrl() {
  return STEP_ACCOUNT_BASE + '/passport/proto.api.passport.v1.PassportService/RegisterDevice'
}
/** 登录链第二步 URL */
function stepSignInUrl() {
  return STEP_ACCOUNT_BASE + '/passport/proto.api.passport.v1.PassportService/SignInByPassword'
}
/**
 * 续期 URL（2026-09-24 实测反解）：
 * PassportService/RefreshToken，方法名按 gRPC-web JSON 通道的 PascalCase 约定试出
 * （RefreshAccessToken / RenewToken / RefreshUserToken / Refresh / RefreshSession / SilentRenew 全部 404）。
 * 请求体 `{}` 即可——凭据走 Cookie（Oasis-Token + Oasis-Webid），二者缺一不可
 * （只缺 Webid → 400 "oasis header is invalid"；只缺 Token → 400 "token is missing"）。
 * 实测语义：**过期但真实**的 token 可以换回本人有效会话（mode=2、oasis_id 一致、RPC 200）；
 * 而签名非法的垃圾 token 只会铸出设备匿名 token（mode=1、身份不同、RPC 401）——
 * 与标准 JWT 刷新一致：签名得是真的，只是过期了。
 * 响应同时轮换 refreshToken（每次都给新的），Set-Cookie 里的 Oasis-Token 才是平台长令牌。
 */
function stepRefreshUrl() {
  return STEP_ACCOUNT_BASE + '/passport/proto.api.passport.v1.PassportService/RefreshToken'
}
/** 套餐 RPC URL（由导入路径拼平台域） */
function stepRpcUrl(path) {
  return STEP_PLATFORM_BASE + path
}

export {
  // codec
  varintBytes, readVarint, pbString, pbVarint, pbMessage, pbDecode,
  pbField, pbStr, pbNum, pbSub, pbSubs,
  // grpc-web
  encodeFrame, parseGrpcWeb,
  // 请求编码 / 响应解析
  encodeSignInByPassword, encodeRegisterDevice, encodeQueryUsages,
  parseAuthResponse, parseRegisterDeviceResponse, jwtClaims, jwtExpiry,
  // 归一
  normalizeStepPlanStatus, normalizeStepCredit, normalizeStepUsagePage, normalizeStepUsages, normalizeStepAccounts, normalizeStepWallet,
  normalizeStepProfile,
  normalizeStepKeys, maskStepKey,
  // 胶囊
  pickStepEntryDisplay,
  // 常量
  STEP_ACCOUNT_BASE, STEP_PLATFORM_BASE, STEP_OASIS_HEADERS, STEP_DEV_SERVICE, STEP_KEY_MAX,
  stepRegisterUrl, stepSignInUrl, stepRpcUrl, stepRefreshUrl,
}
