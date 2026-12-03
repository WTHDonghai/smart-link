/**
 * 登录页：OAuth 2.0 Device Flow。
 * 展示用户码 → 用户在平台页面授权 → 本页轮询换 token。token 只存 sessionStorage。
 */

import { useEffect, useRef, useState } from 'react';
import { describeErrorMessage } from '@/src/utils/errorCauses';
import { requestDeviceCode, pollDeviceToken, PlatformAuthError, type DeviceCodeInfo } from '@admin/services/platformAuth';
import { useSession } from '@admin/store/session';
import { Button, Card } from '@admin/components/ui';

type Phase =
  | { kind: 'idle' }
  | { kind: 'requesting' }
  | { kind: 'authorizing'; info: DeviceCodeInfo; attempt: number }
  | { kind: 'error'; message: string; retryable: boolean }
  | { kind: 'signed-in' };

export function LoginPage({ onSignedIn }: { onSignedIn: () => void }) {
  const { platformBaseUrl, signIn } = useSession();
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const start = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    // 异步落定后只在该 controller 仍是当前尝试时才改 phase：
    // 被取代的旧轮询会晚一点以 cancelled 落定，不能用它覆盖新尝试的状态
    const isCurrent = () => abortRef.current === controller;
    setPhase({ kind: 'requesting' });
    try {
      const info = await requestDeviceCode(platformBaseUrl);
      if (!isCurrent()) return;
      setPhase({ kind: 'authorizing', info, attempt: 0 });
      window.open(info.verificationUri, '_blank', 'noopener');
      const session = await pollDeviceToken(platformBaseUrl, info.deviceCode, {
        expiresIn: info.expiresIn,
        interval: info.interval,
        signal: controller.signal,
        onAttempt: (attempt) => {
          if (isCurrent()) setPhase({ kind: 'authorizing', info, attempt });
        },
      });
      if (!isCurrent()) return;
      signIn(session);
      setPhase({ kind: 'signed-in' });
      onSignedIn();
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof PlatformAuthError && error.kind === 'cancelled') {
        setPhase({ kind: 'idle' });
        return;
      }
      const message = describeErrorMessage(error);
      const retryable = !(error instanceof PlatformAuthError && error.kind === 'poll_terminal');
      setPhase({ kind: 'error', message, retryable });
    }
  };

  const cancel = () => {
    abortRef.current?.abort();
    setPhase({ kind: 'idle' });
  };

  return (
    <div className="flex min-h-screen items-center justify-center p-6">
      <Card className="w-full max-w-md">
        <div className="mb-6 text-center">
          <h1 className="text-xl font-semibold text-neutral-1000">Smart Link 管理端</h1>
          <p className="mt-1 text-sm text-neutral-500">使用文旅平台账号登录（设备授权）</p>
        </div>

        {phase.kind === 'idle' && (
          <Button variant="primary" size="lg" className="w-full" onClick={() => void start()}>
            开始登录
          </Button>
        )}

        {phase.kind === 'requesting' && (
          <p className="text-center text-sm text-neutral-500">正在申请设备授权码…</p>
        )}

        {phase.kind === 'authorizing' && (
          <div className="flex flex-col items-center gap-4">
            <p className="text-sm text-neutral-600">在打开的平台页面输入以下授权码：</p>
            <p className="select-all rounded-md border border-neutral-200 bg-neutral-50 px-6 py-3 font-mono text-3xl font-semibold tracking-[0.3em] text-brand-700">
              {phase.info.userCode || '—'}
            </p>
            <p className="text-xs text-neutral-500">
              没有自动打开？复制此链接：
              <a href={phase.info.verificationUri} target="_blank" rel="noopener noreferrer" className="ml-1 text-brand-600 hover:underline">
                {phase.info.verificationUri}
              </a>
            </p>
            <p className="text-xs text-neutral-500">
              等待授权中（第 {phase.attempt} 次轮询）…
            </p>
            <Button variant="tertiary" size="sm" onClick={cancel}>
              取消登录
            </Button>
          </div>
        )}

        {phase.kind === 'error' && (
          <div className="flex flex-col gap-3">
            <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{phase.message}</p>
            <Button variant={phase.retryable ? 'primary' : 'secondary'} className="w-full" onClick={() => void start()}>
              重新登录
            </Button>
          </div>
        )}

        {phase.kind === 'signed-in' && <p className="text-center text-sm text-green-700">已登录，正在进入…</p>}

        <p className="mt-6 text-center text-xs text-neutral-400">
          网关：<code>{platformBaseUrl}</code>
        </p>
      </Card>
    </div>
  );
}
