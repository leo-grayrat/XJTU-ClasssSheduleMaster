import { HttpSessionClient } from '../http/cookieJar.js';
import { assertSafeXjtuUrl, sanitizeErrorMessage } from '../security.js';
import { encryptCasPassword, getDeviceFingerprint } from './crypto.js';

export const XKFW_BASE_URL = 'https://xkfw.xjtu.edu.cn';
export const JWXT_BASE_URL = 'https://jwxt.xjtu.edu.cn';
export const JWXT_HOME_URL = `${JWXT_BASE_URL}/jwapp/sys/homeapp/index.do`;
export const CAS_BASE_URL = 'https://login.xjtu.edu.cn';

export type LoginTarget = 'xkfw' | 'jwxt';
export type MFAFlow = 'mfa' | 'sec';

export interface MFAInfo {
  type: string; // 'securephone' | 'secureemail'
  state: string;
  gid: string;
  attestServerUrl: string;
  securePhone?: string;
  secureEmail?: string;
  flow: MFAFlow;
}

export interface AccountChoice {
  name: string;
  label: string;
}

export type LoginOutcome =
  | {
      success: true;
      studentCode: string;
      campus: string;
      target?: LoginTarget;
      jwxtLoggedIn?: boolean;
      jwxtNeedsSafetyVerify?: boolean;
    }
  | { captcha_required: true; error?: string }
  | { mfa_required: true; state: string; isSafetyVerify: boolean; target?: LoginTarget }
  | { account_choice_required: true; choices: AccountChoice[] }
  | { error: string };

export interface SessionSnapshot {
  loggedIn: boolean;
  jwxtLoggedIn: boolean;
  jwxtNeedsSafetyVerify: boolean;
  studentCode: string;
  campus: string;
  batchCode: string;
  batchType: string;
  hasToken: boolean;
}

// ── HTML & Response Parsing Helpers (exported for unit tests) ──

export function extractInputValue(html: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`name=["']${escaped}["'][^>]*?value=["']([^"']*)["']`, 'i');
  const m1 = html.match(re1);
  if (m1) return m1[1];
  const re2 = new RegExp(`value=["']([^"']*)["'][^>]*?name=["']${escaped}["']`, 'i');
  const m2 = html.match(re2);
  return m2 ? m2[1] : '';
}

export function extractExecution(html: string): string {
  return extractInputValue(html, 'execution');
}

export function extractAlertMessage(html: string): string {
  const idx = html.indexOf('el-alert');
  if (idx < 0) return '';
  const slice = html.slice(idx, idx + 800);
  const m = slice.match(/title=["']([^"']+)["']/i);
  return m ? m[1].trim() : '';
}

export function isSafetyVerifyPage(html: string): boolean {
  return (
    html.includes('secState') &&
    html.includes('execution') &&
    html.includes('_eventId') &&
    (html.includes('Safety Verify') ||
      html.includes('/cas/sec/initByType') ||
      html.includes('选择安全认证') ||
      html.includes('二次认证'))
  );
}

export function extractAccountChoices(html: string): AccountChoice[] | null {
  if (!html.includes('account-wrap')) return null;
  const choices: AccountChoice[] = [];
  let cursor = html;

  while (true) {
    const wrapIdx = cursor.indexOf('account-wrap');
    if (wrapIdx < 0) break;
    cursor = cursor.slice(wrapIdx);

    const nameMatch = cursor.match(/class=["']name["'][^>]*>([^<]+)</i);
    const labelMatch = cursor.match(/label=["']([^"']+)["']/i);
    if (!nameMatch || !labelMatch) break;

    choices.push({
      name: nameMatch[1].trim(),
      label: labelMatch[1].trim(),
    });

    const advance = Math.max(
      (nameMatch.index ?? 0) + nameMatch[0].length,
      (labelMatch.index ?? 0) + labelMatch[0].length,
    );
    cursor = cursor.slice(advance);
    if (cursor.length < 40) break;
  }

  return choices.length > 0 ? choices : null;
}

export function codeIsOK(code: unknown): boolean {
  return code === 0 || code === 1 || code === '0' || code === '1';
}

export function extractEmployeeNoFromChain(redirectChain: string[]): string {
  for (const u of redirectChain) {
    const m = u.match(/[?&]employeeNo=([^&#]+)/);
    if (m && m[1]) return decodeURIComponent(m[1]);
  }
  return '';
}

const PENDING_CREDENTIAL_TTL_MS = 5 * 60 * 1000; // 待完成 MFA/验证码 凭据最长保留 5 分钟
const ALIVE_CACHE_TTL_MS = 25 * 1000; // 存活探测短期缓存 25 秒，避免高频冗余 RTT
const MFA_SEND_COOLDOWN_MS = 55 * 1000; // 服务端强制 MFA 发送冷却间隔 55 秒

/**
 * 西安交通大学 CAS + xkfw.xjtu.edu.cn + jwxt.xjtu.edu.cn 统一会话管理器。
 * 安全设计：
 * - 明文密码绝不落盘、绝不常驻内存：仅在未完成的 MFA / 验证码流转期暂存（最长 5 分钟并由主动定时器清零），登录完成或失败后立即清零。
 * - 引入会话代际号 (epoch) 与飞行请求中断机制，彻底杜绝登出后并发请求回写 Token 的会话复活竞态。
 * - 登录成功后凭 CAS TGC Cookie 自动完成 xkfw <-> jwxt 跨站 SSO，并完整支持 jwxt Safety Verify 二次安全认证。
 */
export class XjtuCasSession {
  public readonly http = new HttpSessionClient();

  private epoch = 0;
  private account = '';
  private pendingPassword = '';
  private pendingPasswordExpiresAt = 0;
  private pendingPasswordTimer: NodeJS.Timeout | null = null;
  private loginTarget: LoginTarget = 'xkfw';
  private lastXkfwAliveAt = 0;
  private lastJwxtAliveAt = 0;
  private mfaLastSentAt = 0;

  public studentCode = '';
  public token = '';
  public jwxtLoggedIn = false;
  public campus = '';
  public batchCode = '';
  public batchType = '';
  public fpVisitorId = getDeviceFingerprint();

  private pubKeyPem = '';
  private failCount = 0;

  // 验证码重试会话缓存（避免刷新 CAS execution）
  private captchaCASURL = '';
  private captchaExecution = '';
  private captchaFpID = '';

  // MFA / Safety Verify 状态
  private currentMFA: MFAInfo | null = null;
  private pendingMFAState = '';
  private safetyVerifyURL = '';
  private safetyVerifyExecution = '';
  private safetyVerifySecState = '';
  private safetyVerifyEventId = 'submit';
  private safetyVerifySubmit = 'Login1';
  private safetyVerifyTarget: LoginTarget = 'xkfw';
  private jwxtNeedsSafetyVerify = false;

  // 账户身份选择状态
  private accountChoiceExecution = '';
  private accountChoices: AccountChoice[] = [];

  // Singleflight 并发去重槽（绑定会话 epoch，防止并发请求触发多次探测或 register.do 互顶 Token）
  private xkfwAliveInFlight: { epoch: number; promise: Promise<boolean> } | null = null;
  private jwxtAliveInFlight: { epoch: number; promise: Promise<boolean> } | null = null;
  private jwxtSsoInFlight: {
    epoch: number;
    promise: Promise<{ ready: boolean; needsSafetyVerify: boolean }>;
  } | null = null;
  private reloginInFlight: { epoch: number; promise: Promise<boolean> } | null = null;

  private clearInFlightLocks(): void {
    this.xkfwAliveInFlight = null;
    this.jwxtAliveInFlight = null;
    this.jwxtSsoInFlight = null;
    this.reloginInFlight = null;
  }

  public get currentEpoch(): number {
    return this.epoch;
  }

  public invalidateAliveCache(): void {
    this.lastXkfwAliveAt = 0;
    this.lastJwxtAliveAt = 0;
  }

  private assertEpoch(expectedEpoch: number): void {
    if (this.epoch !== expectedEpoch) {
      throw new Error('会话已被重置，当前操作已取消');
    }
  }

  public getStatus(): SessionSnapshot {
    return {
      loggedIn: Boolean((this.token && this.studentCode) || this.jwxtLoggedIn),
      jwxtLoggedIn: this.jwxtLoggedIn,
      jwxtNeedsSafetyVerify: this.jwxtNeedsSafetyVerify,
      studentCode: this.studentCode,
      campus: this.campus,
      batchCode: this.batchCode,
      batchType: this.batchType,
      hasToken: Boolean(this.token),
    };
  }

  public logout(): void {
    this.epoch++;
    this.clearInFlightLocks();
    this.http.reset();
    this.account = '';
    this.clearPendingPassword();
    this.studentCode = '';
    this.token = '';
    this.jwxtLoggedIn = false;
    this.jwxtNeedsSafetyVerify = false;
    this.campus = '';
    this.batchCode = '';
    this.batchType = '';
    this.failCount = 0;
    this.loginTarget = 'xkfw';
    this.lastXkfwAliveAt = 0;
    this.lastJwxtAliveAt = 0;
    this.mfaLastSentAt = 0;
    this.clearTransientFlows();
  }

  private setPendingPassword(pwd: string): void {
    this.clearPendingPassword();
    this.pendingPassword = pwd;
    this.pendingPasswordExpiresAt = Date.now() + PENDING_CREDENTIAL_TTL_MS;
    this.pendingPasswordTimer = setTimeout(() => {
      this.clearPendingPassword();
    }, PENDING_CREDENTIAL_TTL_MS);
    this.pendingPasswordTimer.unref?.();
  }

  private getPendingPassword(): string {
    if (!this.pendingPassword) return '';
    if (Date.now() > this.pendingPasswordExpiresAt) {
      this.clearPendingPassword();
      return '';
    }
    return this.pendingPassword;
  }

  private clearPendingPassword(): void {
    if (this.pendingPasswordTimer) {
      clearTimeout(this.pendingPasswordTimer);
      this.pendingPasswordTimer = null;
    }
    this.pendingPassword = '';
    this.pendingPasswordExpiresAt = 0;
  }

  private clearTransientFlows(): void {
    this.captchaCASURL = '';
    this.captchaExecution = '';
    this.captchaFpID = '';
    this.currentMFA = null;
    this.pendingMFAState = '';
    this.clearSafetyVerify();
    this.accountChoiceExecution = '';
    this.accountChoices = [];
  }

  private clearSafetyVerify(): void {
    this.safetyVerifyURL = '';
    this.safetyVerifyExecution = '';
    this.safetyVerifySecState = '';
    this.safetyVerifyEventId = 'submit';
    this.safetyVerifySubmit = 'Login1';
  }

  private captureSafetyVerify(
    finalUrl: string,
    html: string,
    target: LoginTarget,
  ): { mfa_required: true; state: string; isSafetyVerify: true; target: LoginTarget } | null {
    if (!isSafetyVerifyPage(html)) return null;
    const secState = extractInputValue(html, 'secState');
    const secExec = extractExecution(html);
    if (!secState || !secExec) return null;

    this.safetyVerifyURL = finalUrl;
    this.safetyVerifyExecution = secExec;
    this.safetyVerifySecState = secState;
    this.safetyVerifyEventId = extractInputValue(html, '_eventId') || 'submit';
    this.safetyVerifySubmit = extractInputValue(html, 'submit') || 'Login1';
    this.safetyVerifyTarget = target;
    this.pendingMFAState = secState;
    this.currentMFA = {
      type: 'securephone',
      state: secState,
      gid: '',
      attestServerUrl: '',
      flow: 'sec',
    };
    if (target === 'jwxt') {
      this.jwxtNeedsSafetyVerify = true;
    }
    return { mfa_required: true, state: secState, isSafetyVerify: true, target };
  }

  private resetFailCount(): void {
    this.failCount = 0;
    this.captchaCASURL = '';
    this.captchaExecution = '';
    this.captchaFpID = '';
  }

  public async isSessionAlive(forceCheck = false): Promise<boolean> {
    if (!this.token) return false;
    if (!forceCheck && Date.now() - this.lastXkfwAliveAt < ALIVE_CACHE_TTL_MS) {
      return true;
    }
    const opEpoch = this.epoch;
    if (this.xkfwAliveInFlight && this.xkfwAliveInFlight.epoch === opEpoch) {
      return this.xkfwAliveInFlight.promise;
    }

    let entry: { epoch: number; promise: Promise<boolean> } | null = null;
    const promise = (async () => {
      try {
        const url = `${XKFW_BASE_URL}/xsxkapp/sys/xsxkapp/publicinfo/dictionary.do?timestamp=${Date.now()}`;
        const resp = await this.http.request(url, {
          headers: { Token: this.token },
        });
        if (this.epoch !== opEpoch) return false;
        if (resp.finalUrl.includes('login.xjtu.edu.cn') || resp.finalUrl.includes('/cas/')) {
          this.lastXkfwAliveAt = 0;
          return false;
        }
        if (resp.status !== 200) {
          this.lastXkfwAliveAt = 0;
          return false;
        }
        const j = JSON.parse(resp.bodyText) as {
          data?: { dictionaryList?: { XQ?: Array<{ code: string }> } };
        };
        const ok = Boolean(j?.data?.dictionaryList?.XQ && j.data.dictionaryList.XQ.length > 0);
        this.lastXkfwAliveAt = ok ? Date.now() : 0;
        return ok;
      } catch {
        if (this.epoch === opEpoch) this.lastXkfwAliveAt = 0;
        return false;
      } finally {
        if (this.xkfwAliveInFlight === entry) {
          this.xkfwAliveInFlight = null;
        }
      }
    })();

    entry = { epoch: opEpoch, promise };
    this.xkfwAliveInFlight = entry;
    return promise;
  }

  public async isJwxtAlive(forceCheck = false): Promise<boolean> {
    if (!forceCheck && this.jwxtLoggedIn && Date.now() - this.lastJwxtAliveAt < ALIVE_CACHE_TTL_MS) {
      return true;
    }
    const opEpoch = this.epoch;
    if (this.jwxtAliveInFlight && this.jwxtAliveInFlight.epoch === opEpoch) {
      return this.jwxtAliveInFlight.promise;
    }

    let entry: { epoch: number; promise: Promise<boolean> } | null = null;
    const promise = (async () => {
      try {
        const resp = await this.http.request(
          `${JWXT_BASE_URL}/jwapp/sys/homeapp/api/home/currentUser.do`,
          {
            method: 'GET',
            headers: {
              Referer: `${JWXT_BASE_URL}/jwapp/sys/homeapp/home/index.html?av=&contextPath=/jwapp`,
            },
            timeoutMs: 10000,
          },
        );
        if (this.epoch !== opEpoch) return false;
        if (resp.status !== 200 || resp.finalUrl.includes('login.xjtu.edu.cn')) {
          this.jwxtLoggedIn = false;
          this.lastJwxtAliveAt = 0;
          return false;
        }
        const j = JSON.parse(resp.bodyText) as {
          code?: string | number;
          datas?: { userId?: string; userName?: string };
        };
        const ok =
          (j.code === '0' || j.code === 0) && Boolean(j.datas && typeof j.datas === 'object');
        this.jwxtLoggedIn = ok;
        this.lastJwxtAliveAt = ok ? Date.now() : 0;
        if (ok && !this.studentCode && j.datas?.userId) {
          this.studentCode = String(j.datas.userId).trim();
        }
        return ok;
      } catch {
        if (this.epoch === opEpoch) {
          this.jwxtLoggedIn = false;
          this.lastJwxtAliveAt = 0;
        }
        return false;
      } finally {
        if (this.jwxtAliveInFlight === entry) {
          this.jwxtAliveInFlight = null;
        }
      }
    })();

    entry = { epoch: opEpoch, promise };
    this.jwxtAliveInFlight = entry;
    return promise;
  }

  /**
   * 尝试复用已有 CAS TGC Cookie 单点登录本科教务系统 (jwxt.xjtu.edu.cn)，无需用户再次输入密码。
   * 注意：jwxt (client_id=1675) 为高敏感 OAuth 应用，即便已有 TGC 也可能触发 CAS Safety Verify；
   * 此时捕获二次认证上下文并标记 jwxtNeedsSafetyVerify=true，前端可直接走免密短信/邮箱二验完成接通。
   */
  public async ensureJwxtSso(forceCheck = false): Promise<{
    ready: boolean;
    needsSafetyVerify: boolean;
  }> {
    if (await this.isJwxtAlive(forceCheck)) {
      this.jwxtNeedsSafetyVerify = false;
      return { ready: true, needsSafetyVerify: false };
    }
    if (this.http.jar.size() === 0) {
      return { ready: false, needsSafetyVerify: false };
    }

    const opEpoch = this.epoch;
    if (this.jwxtSsoInFlight && this.jwxtSsoInFlight.epoch === opEpoch) {
      return this.jwxtSsoInFlight.promise;
    }

    let entry: {
      epoch: number;
      promise: Promise<{ ready: boolean; needsSafetyVerify: boolean }>;
    } | null = null;
    const promise = (async () => {
      try {
        const resp = await this.http.request(JWXT_HOME_URL, {
          method: 'GET',
          timeoutMs: 15000,
        });
        if (this.epoch !== opEpoch) {
          return { ready: false, needsSafetyVerify: false };
        }

        const sv = this.captureSafetyVerify(resp.finalUrl, resp.bodyText, 'jwxt');
        if (sv) {
          this.jwxtLoggedIn = false;
          this.lastJwxtAliveAt = 0;
          return { ready: false, needsSafetyVerify: true };
        }

        if (resp.finalUrl.includes('login.xjtu.edu.cn') || resp.finalUrl.includes('/cas/')) {
          this.jwxtLoggedIn = false;
          this.lastJwxtAliveAt = 0;
          return { ready: false, needsSafetyVerify: false };
        }

        const alive = await this.isJwxtAlive(true);
        if (this.epoch !== opEpoch) {
          return { ready: false, needsSafetyVerify: false };
        }
        if (alive) {
          this.jwxtNeedsSafetyVerify = false;
          return { ready: true, needsSafetyVerify: false };
        }
        // 某些时段 currentUser.do 结构变化但已成功落地 jwxt 首页：按最终 URL 兜底
        if (resp.status === 200 && resp.finalUrl.startsWith(JWXT_BASE_URL)) {
          this.jwxtLoggedIn = true;
          this.jwxtNeedsSafetyVerify = false;
          this.lastJwxtAliveAt = Date.now();
          return { ready: true, needsSafetyVerify: false };
        }
        return { ready: false, needsSafetyVerify: false };
      } catch {
        if (this.epoch === opEpoch) {
          this.jwxtLoggedIn = false;
          this.lastJwxtAliveAt = 0;
        }
        return { ready: false, needsSafetyVerify: false };
      } finally {
        if (this.jwxtSsoInFlight === entry) {
          this.jwxtSsoInFlight = null;
        }
      }
    })();

    entry = { epoch: opEpoch, promise };
    this.jwxtSsoInFlight = entry;
    return promise;
  }

  public async reloginIfNeeded(): Promise<boolean> {
    const opEpoch = this.epoch;
    if (this.reloginInFlight && this.reloginInFlight.epoch === opEpoch) {
      return this.reloginInFlight.promise;
    }

    let entry: { epoch: number; promise: Promise<boolean> } | null = null;
    const promise = (async () => {
      try {
        if (await this.isSessionAlive(true)) return true;
        if (this.epoch !== opEpoch) return false;
        // 1. 先尝试直接用现有 cookie 调用 register.do 续期
        try {
          await this.doRegister(this.studentCode || 'null', opEpoch);
          if (this.epoch !== opEpoch) return false;
          if (await this.isSessionAlive(true)) return true;
        } catch {
          if (this.epoch !== opEpoch) return false;
        }
        // 2. 尝试通过 CAS TGC Cookie 静默 SSO 重建 xkfw 会话（不依赖内存明文密码）
        try {
          const ssoResp = await this.http.request(XKFW_BASE_URL, { method: 'GET' });
          if (this.epoch !== opEpoch) return false;
          if (
            !ssoResp.finalUrl.includes('login.xjtu.edu.cn') &&
            ssoResp.finalUrl.includes('xkfw.xjtu.edu.cn')
          ) {
            const emp = extractEmployeeNoFromChain(ssoResp.redirectChain);
            await this.doRegister(emp, opEpoch);
            if (this.epoch !== opEpoch) return false;
            if (await this.isSessionAlive(true)) return true;
          }
        } catch {
          // fall through
        }
        return false;
      } finally {
        if (this.reloginInFlight === entry) {
          this.reloginInFlight = null;
        }
      }
    })();

    entry = { epoch: opEpoch, promise };
    this.reloginInFlight = entry;
    return promise;
  }

  public async login(
    account: string,
    password: string,
    captcha = '',
    target: LoginTarget = 'xkfw',
  ): Promise<LoginOutcome> {
    const isCaptchaRetry = Boolean(captcha && this.captchaCASURL);
    if (!isCaptchaRetry) {
      // 新登录会话：递增代际号并中止任何残留飞行请求，重置 cookie jar 与失败计数
      this.epoch++;
      this.clearInFlightLocks();
      this.http.reset();
      this.token = '';
      this.jwxtLoggedIn = false;
      this.jwxtNeedsSafetyVerify = false;
      this.lastXkfwAliveAt = 0;
      this.lastJwxtAliveAt = 0;
      this.failCount = 0;
      this.clearTransientFlows();
    }
    const opEpoch = this.epoch;

    this.account = account.trim();
    // 最小化内存暴露：默认不缓存明文密码，仅在 detectMFA 确认进入标准 MFA 流程时短暂暂存
    this.clearPendingPassword();
    this.loginTarget = target;

    const entryUrl = target === 'jwxt' ? JWXT_HOME_URL : XKFW_BASE_URL;

    let casURL = '';
    let execution = '';
    let mfaState = '';
    let fpID = '';
    let encPwd = '';

    try {
      if (isCaptchaRetry) {
        casURL = this.captchaCASURL;
        execution = this.captchaExecution;
        fpID = this.captchaFpID || getDeviceFingerprint();
        if (!this.pubKeyPem) {
          await this.fetchPublicKey();
        }
        this.assertEpoch(opEpoch);
        encPwd = encryptCasPassword(this.pubKeyPem, password);

        const mfaDetect = await this.detectMFA(this.account, encPwd, fpID);
        this.assertEpoch(opEpoch);
        if (mfaDetect) {
          mfaState = mfaDetect.state;
          if (mfaDetect.need) {
            this.setPendingPassword(password);
            this.pendingMFAState = mfaState;
            this.currentMFA = {
              type: 'securephone',
              state: mfaState,
              gid: '',
              attestServerUrl: '',
              flow: 'mfa',
            };
            this.clearSafetyVerify();
            return { mfa_required: true, state: mfaState, isSafetyVerify: false };
          }
        }
      } else {
        fpID = getDeviceFingerprint();
        this.fpVisitorId = fpID;

        // Step 1: GET entryUrl -> 重定向至 CAS 登录页（写入 CAS Session Cookie）
        const initResp = await this.http.request(entryUrl, { method: 'GET' });
        this.assertEpoch(opEpoch);
        casURL = initResp.finalUrl;

        // 入口跳转阶段就命中 Safety Verify（例如已有 TGC 访问高敏感 OAuth 应用）
        const initSv = this.captureSafetyVerify(initResp.finalUrl, initResp.bodyText, target);
        if (initSv) {
          return initSv;
        }

        execution = extractExecution(initResp.bodyText);

        // 若已经因特殊网络环境直接完成 SSO
        if (!casURL.includes('login.xjtu.edu.cn')) {
          return await this.finalizeLogin(initResp.redirectChain, target, opEpoch);
        }

        if (!execution) {
          this.clearPendingPassword();
          return { error: '未能从西交 CAS 登录页提取 execution 参数，请检查校园网连接' };
        }

        // Step 2: 获取 RSA 公钥并加密密码
        await this.fetchPublicKey();
        this.assertEpoch(opEpoch);
        encPwd = encryptCasPassword(this.pubKeyPem, password);

        // Step 3: 检测 MFA
        const mfaDetect = await this.detectMFA(this.account, encPwd, fpID);
        this.assertEpoch(opEpoch);
        if (mfaDetect) {
          mfaState = mfaDetect.state;
          if (mfaDetect.need) {
            this.setPendingPassword(password);
            this.pendingMFAState = mfaState;
            this.currentMFA = {
              type: 'securephone',
              state: mfaState,
              gid: '',
              attestServerUrl: '',
              flow: 'mfa',
            };
            this.clearSafetyVerify();
            return { mfa_required: true, state: mfaState, isSafetyVerify: false };
          }
        }

        // 缓存当前 CAS 会话供验证码重试复用
        this.captchaCASURL = casURL;
        this.captchaExecution = execution;
        this.captchaFpID = fpID;
      }

      // 预检：连续失败 >= 3 次且未传验证码时，不向 CAS 发 POST 以避免触发 reCAPTCHA
      if (this.failCount >= 3 && !captcha) {
        return { captcha_required: true };
      }

      return await this.postCASForm(casURL, encPwd, execution, mfaState, fpID, captcha, opEpoch);
    } catch (err) {
      if (this.epoch === opEpoch) {
        this.clearPendingPassword();
      }
      return { error: `连接西交认证服务失败：${sanitizeErrorMessage(err)}` };
    }
  }

  public async getCaptchaImage(): Promise<Buffer> {
    const resp = await this.http.request(`${CAS_BASE_URL}/cas/captcha.jpg`, {
      method: 'GET',
      followRedirects: true,
      maxBytes: 512 * 1024,
    });
    if (resp.status !== 200) {
      throw new Error(`获取验证码图片失败 (HTTP ${resp.status})`);
    }
    return resp.bodyBuffer;
  }

  public async initMFA(
    method: 'securephone' | 'secureemail',
  ): Promise<{ target: string; type: string }> {
    const opEpoch = this.epoch;
    const mfaState = this.pendingMFAState || this.currentMFA?.state || '';
    if (!mfaState) {
      throw new Error('没有可用的 MFA 状态，请先提交账号密码登录');
    }
    const flow: MFAFlow = this.currentMFA?.flow === 'sec' ? 'sec' : 'mfa';
    const url = `${CAS_BASE_URL}/cas/${flow}/initByType/${method}?state=${encodeURIComponent(mfaState)}`;
    const resp = await this.http.request(url, { method: 'GET' });
    this.assertEpoch(opEpoch);
    const j = JSON.parse(resp.bodyText) as {
      code: number;
      data?: {
        gid?: string;
        attestServerUrl?: string;
        securePhone?: string;
        secureEmail?: string;
      };
    };

    if (j.code !== 0 || !j.data?.gid) {
      throw new Error(`MFA 初始化失败 (code=${j.code})`);
    }

    const rawAttest = (j.data.attestServerUrl || `${CAS_BASE_URL}/attest`).replace(/\/+$/, '');
    // 防 SSRF 与路径污染：校验远端返回的 attestServerUrl 必须为纯净西交官方 HTTPS 基址（无 query/hash）
    const parsedAttest = new URL(rawAttest);
    assertSafeXjtuUrl(parsedAttest, 'GET');
    if (parsedAttest.search || parsedAttest.hash) {
      throw new Error('安全拦截：MFA 认证服务地址包含非法查询或片段参数');
    }

    this.currentMFA = {
      type: method,
      state: mfaState,
      gid: j.data.gid,
      attestServerUrl: rawAttest,
      securePhone: j.data.securePhone,
      secureEmail: j.data.secureEmail,
      flow,
    };

    return {
      type: method,
      target: method === 'securephone' ? j.data.securePhone || '' : j.data.secureEmail || '',
    };
  }

  public async sendMFACode(retriesLeft = 1, isInternalRetry = false): Promise<void> {
    if (!this.currentMFA || !this.currentMFA.gid) {
      throw new Error('MFA 尚未初始化');
    }
    if (!isInternalRetry && this.mfaLastSentAt > 0) {
      const elapsed = Date.now() - this.mfaLastSentAt;
      if (elapsed < MFA_SEND_COOLDOWN_MS) {
        const waitSec = Math.ceil((MFA_SEND_COOLDOWN_MS - elapsed) / 1000);
        throw new Error(`验证码发送过于频繁，请 ${waitSec} 秒后再试`);
      }
    }
    const opEpoch = this.epoch;
    const url = `${this.currentMFA.attestServerUrl}/api/guard/${this.currentMFA.type}/send`;
    const resp = await this.http.request(url, {
      method: 'POST',
      json: { gid: this.currentMFA.gid }, // 关键：attest 接口必须使用 application/json
    });
    this.assertEpoch(opEpoch);
    const j = JSON.parse(resp.bodyText) as { code?: number; data?: { result?: string } };
    if (j.code !== 0) {
      if (j.data?.result === 'expired' && retriesLeft > 0) {
        await new Promise((r) => setTimeout(r, 500));
        this.assertEpoch(opEpoch);
        await this.initMFA(this.currentMFA.type as 'securephone' | 'secureemail');
        await this.sendMFACode(retriesLeft - 1, true);
        return;
      }
      throw new Error('发送验证码失败，请稍后重试');
    }
    this.mfaLastSentAt = Date.now();
  }

  public async verifyMFACode(code: string): Promise<LoginOutcome> {
    if (!this.currentMFA || !this.currentMFA.gid) {
      return { error: 'MFA 尚未初始化，请重新开始验证' };
    }
    const opEpoch = this.epoch;
    const url = `${this.currentMFA.attestServerUrl}/api/guard/${this.currentMFA.type}/valid`;
    let resp;
    try {
      resp = await this.http.request(url, {
        method: 'POST',
        json: { gid: this.currentMFA.gid, code: code.trim() },
      });
    } catch (err) {
      return { error: `校验动态验证码请求失败：${sanitizeErrorMessage(err)}` };
    }
    if (this.epoch !== opEpoch) {
      return { error: '会话已被重置，请重新登录' };
    }

    let j: { code?: number; data?: { status?: number | string } };
    try {
      j = JSON.parse(resp.bodyText) as { code?: number; data?: { status?: number | string } };
    } catch {
      return { error: '解析验证码校验响应失败' };
    }

    // 关键坑点（见 CAS-LOGIN-GUIDE.md）：status 可能是数字 2 或字符串 "2"
    const statusOK = j.data?.status === 2 || j.data?.status === '2';
    if (j.code !== 0 || !statusOK) {
      return { error: '验证码错误' };
    }

    try {
      if (this.currentMFA.flow === 'sec') {
        const outcome = await this.finishSafetyVerifyLogin(opEpoch);
        if (this.epoch === opEpoch) this.currentMFA = null;
        return outcome;
      }

      const outcome = await this.completeMFALogin(opEpoch);
      if (this.epoch === opEpoch) this.currentMFA = null;
      return outcome;
    } catch (err) {
      if (this.epoch === opEpoch) this.currentMFA = null;
      return { error: `MFA 验证通过但完成登录失败：${sanitizeErrorMessage(err)}` };
    }
  }

  public async chooseAccount(accountType: 'undergraduate' | 'postgraduate'): Promise<LoginOutcome> {
    if (this.accountChoices.length === 0 || !this.accountChoiceExecution) {
      return { error: '没有待处理的账户身份选择' };
    }
    const opEpoch = this.epoch;
    const keyword = accountType === 'undergraduate' ? '本科' : '研究';
    const picked =
      this.accountChoices.find((c) => c.name.includes(keyword)) ?? this.accountChoices[0];

    let resp;
    try {
      resp = await this.http.request(`${CAS_BASE_URL}/cas/login`, {
        method: 'POST',
        form: {
          execution: this.accountChoiceExecution,
          _eventId: 'submit',
          geolocation: '',
          fpVisitorId: this.fpVisitorId,
          trustAgent: 'false',
          username: picked.label,
          useDefault: 'false',
        },
      });
    } catch (err) {
      if (this.epoch === opEpoch) {
        this.accountChoiceExecution = '';
        this.accountChoices = [];
        this.clearPendingPassword();
      }
      return { error: `账户身份选择请求失败：${sanitizeErrorMessage(err)}` };
    }
    if (this.epoch !== opEpoch) {
      return { error: '会话已被重置，请重新登录' };
    }

    this.accountChoiceExecution = '';
    this.accountChoices = [];

    const alertMsg = extractAlertMessage(resp.bodyText);
    if (alertMsg) {
      this.clearPendingPassword();
      return { error: `账户身份选择失败：${alertMsg}` };
    }

    // 账户身份选择提交后，高敏感应用可能紧接着触发 Safety Verify
    const postSv = this.captureSafetyVerify(resp.finalUrl, resp.bodyText, this.loginTarget);
    if (postSv) {
      return postSv;
    }

    return await this.finalizeLogin(resp.redirectChain, this.loginTarget, opEpoch);
  }

  private async fetchPublicKey(): Promise<void> {
    const resp = await this.http.request(`${CAS_BASE_URL}/cas/jwt/publicKey`, { method: 'GET' });
    if (resp.status !== 200 || !resp.bodyText.trim()) {
      throw new Error('获取 CAS RSA 公钥失败');
    }
    this.pubKeyPem = resp.bodyText.trim();
  }

  private async detectMFA(
    account: string,
    encPwd: string,
    fpID: string,
  ): Promise<{ need: boolean; state: string } | null> {
    try {
      const resp = await this.http.request(`${CAS_BASE_URL}/cas/mfa/detect`, {
        method: 'POST',
        form: {
          loginType: 'passwordLogin',
          username: account,
          password: encPwd,
          fpVisitorId: fpID,
        },
      });
      const j = JSON.parse(resp.bodyText) as {
        code?: number;
        data?: { need?: boolean; state?: string };
      };
      return {
        need: Boolean(j.data?.need),
        state: j.data?.state || '',
      };
    } catch {
      return null;
    }
  }

  private async postCASForm(
    casURL: string,
    encPwd: string,
    execution: string,
    mfaState: string,
    fpID: string,
    captcha: string,
    opEpoch: number,
  ): Promise<LoginOutcome> {
    const resp = await this.http.request(casURL, {
      method: 'POST',
      form: {
        username: this.account,
        password: encPwd,
        captcha,
        currentMenu: '1',
        failN: String(this.failCount),
        mfaState,
        execution,
        _eventId: 'submit',
        geolocation: '',
        fpVisitorId: fpID,
        trustAgent: 'false',
        submit1: 'Login1',
      },
    });
    this.assertEpoch(opEpoch);

    if (resp.status === 401) {
      this.failCount++;
      this.clearPendingPassword();
      return { error: '登录失败：用户名或密码错误' };
    }

    const body = resp.bodyText;
    const alertMsg = extractAlertMessage(body);

    // 关键顺序修正：Safety Verify 与账户选择页同样包含 fm1 + execution，
    // 必须在 isCASPage/captcha 判断之前优先识别，否则 jwxt 等强制二验的 OAuth 应用会被误判为图形验证码！
    const sv = this.captureSafetyVerify(resp.finalUrl, body, this.loginTarget);
    if (sv) {
      return sv;
    }

    const choices = extractAccountChoices(body);
    if (choices) {
      this.accountChoiceExecution = extractExecution(body);
      this.accountChoices = choices;
      return { account_choice_required: true, choices };
    }

    const isCASPage =
      resp.finalUrl.includes('login.xjtu.edu.cn') &&
      body.includes('fm1') &&
      body.includes('execution');

    if (isCASPage) {
      const newExec = extractExecution(body);
      if (newExec) {
        this.captchaExecution = newExec;
        this.captchaCASURL = resp.finalUrl;
      }
    }

    const captchaLikely = this.failCount >= 3 || Boolean(captcha) || !alertMsg;
    if (isCASPage && captchaLikely) {
      this.failCount++;
      let reason = alertMsg;
      if (reason.includes('reCAPTCHA')) {
        reason = '验证码错误，请重试';
      } else if (!reason && captcha) {
        reason = '验证码错误，请重试';
      }
      return { captcha_required: true, ...(reason ? { error: reason } : {}) };
    }

    if (alertMsg) {
      this.failCount++;
      this.clearPendingPassword();
      return { error: `登录失败：${alertMsg}` };
    }

    return await this.finalizeLogin(resp.redirectChain, this.loginTarget, opEpoch);
  }

  /**
   * MFA 校验通过后直接向 CAS 提交表单，不再次调用 detectMFA（避免 mfaFirstNeed=true 死循环）
   */
  private async completeMFALogin(opEpoch: number): Promise<LoginOutcome> {
    const mfaState = this.currentMFA?.state || '';
    const pendingPwd = this.getPendingPassword();
    if (!pendingPwd) {
      return { error: '登录临时凭据已超时清除，请重新输入账号密码' };
    }

    const entryUrl = this.loginTarget === 'jwxt' ? JWXT_HOME_URL : XKFW_BASE_URL;
    const initResp = await this.http.request(entryUrl, { method: 'GET' });
    this.assertEpoch(opEpoch);
    const casURL = initResp.finalUrl;

    const initSv = this.captureSafetyVerify(initResp.finalUrl, initResp.bodyText, this.loginTarget);
    if (initSv) {
      return initSv;
    }

    const execution = extractExecution(initResp.bodyText);

    if (!casURL.includes('login.xjtu.edu.cn')) {
      return await this.finalizeLogin(initResp.redirectChain, this.loginTarget, opEpoch);
    }

    if (!this.pubKeyPem) {
      await this.fetchPublicKey();
    }
    this.assertEpoch(opEpoch);
    const encPwd = encryptCasPassword(this.pubKeyPem, pendingPwd);
    // 读后即焚：密文生成后立即从内存清零明文密码，不再滞留至表单响应返回
    this.clearPendingPassword();

    return this.postCASForm(
      casURL,
      encPwd,
      execution,
      mfaState,
      this.fpVisitorId,
      '',
      opEpoch,
    );
  }

  private async finishSafetyVerifyLogin(opEpoch: number): Promise<LoginOutcome> {
    if (!this.safetyVerifyURL) {
      return { error: '没有待处理的 Safety Verify 二次认证' };
    }
    const target = this.safetyVerifyTarget;
    const resp = await this.http.request(this.safetyVerifyURL, {
      method: 'POST',
      form: {
        secState: this.safetyVerifySecState,
        execution: this.safetyVerifyExecution,
        _eventId: this.safetyVerifyEventId || 'submit',
        geolocation: '',
        fpVisitorId: this.fpVisitorId,
        submit: this.safetyVerifySubmit || 'Login1',
      },
    });
    this.assertEpoch(opEpoch);
    this.clearSafetyVerify();

    if (resp.status === 401 || isSafetyVerifyPage(resp.bodyText)) {
      this.clearPendingPassword();
      return { error: '二次安全认证未通过，请重试' };
    }
    const alertMsg = extractAlertMessage(resp.bodyText);
    if (alertMsg) {
      this.clearPendingPassword();
      return { error: `二次安全认证失败：${alertMsg}` };
    }

    const choices = extractAccountChoices(resp.bodyText);
    if (choices) {
      this.loginTarget = target;
      this.accountChoiceExecution = extractExecution(resp.bodyText);
      this.accountChoices = choices;
      return { account_choice_required: true, choices };
    }

    return await this.finalizeLogin(resp.redirectChain, target, opEpoch);
  }

  private async finalizeLogin(
    redirectChain: string[],
    target: LoginTarget = this.loginTarget,
    opEpoch = this.epoch,
  ): Promise<LoginOutcome> {
    this.assertEpoch(opEpoch);
    // 认证流程结束：立即从内存清除明文密码，绝不滞留
    this.clearPendingPassword();

    if (target === 'jwxt') {
      // 确保完整落到 jwxt 首页，并识别可能追加的 Safety Verify
      let ok = await this.isJwxtAlive(true);
      this.assertEpoch(opEpoch);
      if (!ok) {
        const sso = await this.ensureJwxtSso(true);
        this.assertEpoch(opEpoch);
        if (sso.needsSafetyVerify && this.pendingMFAState) {
          return {
            mfa_required: true,
            state: this.pendingMFAState,
            isSafetyVerify: true,
            target: 'jwxt',
          };
        }
        ok = sso.ready;
      }
      if (!ok) {
        return { error: '已通过统一身份认证，但教务系统会话未能建立，请检查校园网后重试' };
      }
      if (!this.studentCode) {
        this.studentCode = this.account;
      }
      this.jwxtLoggedIn = true;
      this.jwxtNeedsSafetyVerify = false;
      this.lastJwxtAliveAt = Date.now();
      this.resetFailCount();
      return {
        success: true,
        studentCode: this.studentCode,
        campus: this.campus,
        target: 'jwxt',
        jwxtLoggedIn: true,
        jwxtNeedsSafetyVerify: false,
      };
    }

    // 统一认证：先完成 xkfw 注册，再尝试静默 SSO 打通 jwxt（全校跨选）
    const emp = extractEmployeeNoFromChain(redirectChain);
    try {
      await this.doRegister(emp, opEpoch);
    } catch (xkfwErr) {
      this.assertEpoch(opEpoch);
      // 若选课系统当前休眠/未开放导致 register.do 失败，自动回退尝试接通 jwxt 全校课表
      const sso = await this.ensureJwxtSso(true);
      this.assertEpoch(opEpoch);
      if (sso.ready) {
        if (!this.studentCode) this.studentCode = emp || this.account;
        return {
          success: true,
          studentCode: this.studentCode,
          campus: this.campus,
          target: 'jwxt',
          jwxtLoggedIn: true,
          jwxtNeedsSafetyVerify: false,
        };
      }
      if (sso.needsSafetyVerify && this.pendingMFAState) {
        return {
          mfa_required: true,
          state: this.pendingMFAState,
          isSafetyVerify: true,
          target: 'jwxt',
        };
      }
      throw xkfwErr;
    }

    // xkfw 已成功：顺带静默探测/打通 jwxt 全校课表 SSO（失败不影响主登录）
    const jwxtSso = await this.ensureJwxtSso();
    this.assertEpoch(opEpoch);
    return {
      success: true,
      studentCode: this.studentCode,
      campus: this.campus,
      target: 'xkfw',
      jwxtLoggedIn: jwxtSso.ready,
      jwxtNeedsSafetyVerify: jwxtSso.needsSafetyVerify,
    };
  }

  private async doRegister(employeeNo = '', opEpoch = this.epoch): Promise<void> {
    const candidates = Array.from(
      new Set([employeeNo, 'null', this.account].filter((x) => Boolean(x))),
    );

    for (const num of candidates) {
      this.assertEpoch(opEpoch);
      const regUrl = `${XKFW_BASE_URL}/xsxkapp/sys/xsxkapp/student/register.do?number=${encodeURIComponent(num)}`;
      const resp = await this.http.request(regUrl, { method: 'GET' });
      this.assertEpoch(opEpoch);

      try {
        const j = JSON.parse(resp.bodyText) as {
          code?: number | string;
          data?: { token?: string; number?: string };
        };
        if (codeIsOK(j.code) && j.data?.token) {
          this.token = j.data.token;
          this.http.setDefaultHeader('Token', this.token);
          this.lastXkfwAliveAt = Date.now();
          if (j.data.number) {
            this.studentCode = j.data.number;
          } else if (employeeNo) {
            this.studentCode = employeeNo;
          } else if (this.account) {
            this.studentCode = this.account;
          }
          this.resetFailCount();
          return;
        }
      } catch {
        // try next candidate
      }
    }

    throw new Error('注册选课会话失败（选课系统暂未返回有效会话令牌）');
  }
}
