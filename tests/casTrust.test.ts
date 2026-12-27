import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { XjtuCasSession } from '../server/auth/casClient';

afterEach(() => vi.restoreAllMocks());

describe('CAS trusted-device request', () => {
  it('does not request a trusted device when submitting login or choosing an account', async () => {
    vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
    const session = new XjtuCasSession();
    const request = vi.spyOn(session.http, 'request').mockResolvedValue({
      status: 401, finalUrl: 'https://login.xjtu.edu.cn/cas/login', redirectChain: [],
      headers: new Headers(), bodyBuffer: Buffer.from(''), bodyText: '',
    });
    // Exercise the actual private form builder without contacting CAS or supplying credentials.
    const formBuilder = session as unknown as {
      postCASForm: (url: string, pwd: string, execution: string, state: string,
        fingerprint: string, captcha: string, epoch: number) => Promise<unknown>;
      accountChoiceExecution: string;
      accountChoices: Array<{ name: string; label: string }>;
    };
    await formBuilder.postCASForm('https://login.xjtu.edu.cn/cas/login',
      'test', 'execution', 'state', 'fp', '', session.currentEpoch);
    expect(request.mock.calls[0][1]?.form?.trustAgent).toBe('false');
    formBuilder.accountChoiceExecution = 'execution';
    formBuilder.accountChoices = [{ name: '本科', label: 'test' }];
    request.mockRejectedValueOnce(new Error('mock response'));
    await session.chooseAccount('undergraduate');
    expect(request.mock.calls[1][1]?.form?.trustAgent).toBe('false');
    session.logout();
  });
});
