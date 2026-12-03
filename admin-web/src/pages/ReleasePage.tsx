/**
 * 版本管理页：拖入 release/desktop 三件套 → 解析校验 → 预签名直传 OSS → 发布到平台（登记版本）。
 * 另可查询平台已登记的最新版本。
 *
 * 发布是不可逆的外部动作：一发布，所有开了自动更新的客户端即收到推送。
 * UI 强制二次确认（弹窗展示版本、对象键、发布说明），不提供一键「上传并发布」。
 *
 * OSS 当前未开放下载，下载链接暂不生成；对象键列出便于在 OSS 控制台核对。
 */

import { useCallback, useMemo, useState } from 'react';
import { describeErrorMessage } from '@/src/utils/errorCauses';
import {
  toReleaseFiles,
  resolveReleaseManifest,
  uploadRelease,
  publishResolvedRelease,
  type ReleaseFile,
  type ReleaseUploadProgress,
  type ResolvedRelease,
} from '@admin/services/releaseUpload';
import {
  loadLocalReleases,
  recordLocalRelease,
  removeLocalRelease,
  sortReleasesDesc,
  fetchPlatformLatestVersion,
  type LocalReleaseRecord,
  type PlatformLatestVersion,
} from '@admin/services/releaseRegistry';
import { useSession } from '@admin/store/session';
import { Badge, Button, Card, EmptyState, Modal, StatTile } from '@admin/components/ui';

type UploadPhase =
  | { kind: 'idle' }
  | { kind: 'resolving' }
  | { kind: 'ready'; resolved: ResolvedRelease; sizes: Record<string, number> }
  | { kind: 'uploading'; resolved: ResolvedRelease; progress: Record<string, ReleaseUploadProgress> }
  | { kind: 'done'; resolved: ResolvedRelease; keys: string[] }
  | { kind: 'error'; message: string };

type PublishPhase =
  | { kind: 'idle' }
  | { kind: 'confirming' }
  | { kind: 'publishing' }
  | { kind: 'done'; message: string }
  | { kind: 'error'; message: string };

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function ReleasePage() {
  const { usable, session, platformBaseUrl } = useSession();
  const [files, setFiles] = useState<ReleaseFile[]>([]);
  const [phase, setPhase] = useState<UploadPhase>({ kind: 'idle' });
  const [publishPhase, setPublishPhase] = useState<PublishPhase>({ kind: 'idle' });
  const [releaseNotes, setReleaseNotes] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [records, setRecords] = useState<LocalReleaseRecord[]>(() => sortReleasesDesc(loadLocalReleases()));
  const [stationId, setStationId] = useState(() => localStorage.getItem('smartlink_admin_station_id') ?? '');
  const [latest, setLatest] = useState<PlatformLatestVersion | null>(null);
  const [latestError, setLatestError] = useState<string | null>(null);
  const [querying, setQuerying] = useState(false);

  const resolveFiles = useCallback(async (list: ReleaseFile[]) => {
    setPhase({ kind: 'resolving' });
    try {
      const resolved = await resolveReleaseManifest(list);
      const sizes = Object.fromEntries(resolved.manifest.files.map((n) => [n, resolved.byName.get(n)!.size]));
      setPhase({ kind: 'ready', resolved, sizes });
    } catch (error) {
      setPhase({ kind: 'error', message: describeErrorMessage(error) });
    }
  }, []);

  /** 选定/拖入文件后：重置状态并立刻解析 latest.yml，成功即进入 ready（显示上传按钮） */
  const acceptFiles = useCallback((list: FileList | File[]) => {
    const next = toReleaseFiles(list);
    setFiles(next);
    setPublishPhase({ kind: 'idle' });
    setReleaseNotes('');
    if (next.length === 0) {
      setPhase({ kind: 'idle' });
      return;
    }
    void resolveFiles(next);
  }, [resolveFiles]);

  const onDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    setDragOver(false);
    if (event.dataTransfer.files.length === 0) return;
    acceptFiles(event.dataTransfer.files);
  }, [acceptFiles]);

  const upload = async () => {
    if (phase.kind !== 'ready') return;
    if (!usable || !session) {
      setPhase({ kind: 'error', message: '未登录或 token 已过期，请先登录' });
      return;
    }
    setPhase({ kind: 'uploading', resolved: phase.resolved, progress: {} });
    try {
      const result = await uploadRelease(phase.resolved.manifest, phase.resolved.byName, {
        platformBaseUrl,
        accessToken: session.accessToken,
        onProgress: (p) => setPhase((prev) => (prev.kind === 'uploading' ? { kind: 'uploading', resolved: prev.resolved, progress: { ...prev.progress, [p.fileName]: p } } : prev)),
      });
      const next = recordLocalRelease({
        version: result.manifest.version,
        installerFileName: result.manifest.installerFileName,
        objectKeys: result.uploaded.map((u) => u.objectKey),
        uploadedAt: new Date().toISOString(),
        tenantId: session.tenantId,
        totalBytes: result.uploaded.reduce((s, u) => s + u.byteSize, 0),
      });
      setRecords(sortReleasesDesc(next));
      setPhase({ kind: 'done', resolved: phase.resolved, keys: result.uploaded.map((u) => u.objectKey) });
      setFiles([]);
    } catch (error) {
      setPhase({ kind: 'error', message: describeErrorMessage(error) });
    }
  };

  const publish = async () => {
    if (phase.kind !== 'done') return;
    if (!usable || !session) {
      setPublishPhase({ kind: 'error', message: '未登录或 token 已过期，请先登录' });
      return;
    }
    setPublishPhase({ kind: 'publishing' });
    try {
      const result = await publishResolvedRelease(phase.resolved, releaseNotes, {
        platformBaseUrl,
        accessToken: session.accessToken,
      });
      setPublishPhase({ kind: 'done', message: result.message || '发布成功' });
      setLatest({ version: result.version, needUpgrade: true, downloadDirectory: undefined });
    } catch (error) {
      setPublishPhase({ kind: 'error', message: describeErrorMessage(error) });
    }
  };

  const queryLatest = async () => {
    if (!usable || !session || !stationId.trim()) {
      setLatestError('需要已登录且填写 stationId');
      return;
    }
    setQuerying(true);
    setLatestError(null);
    localStorage.setItem('smartlink_admin_station_id', stationId.trim());
    try {
      setLatest(await fetchPlatformLatestVersion({ platformBaseUrl, accessToken: session.accessToken, stationId }));
    } catch (error) {
      setLatestError(describeErrorMessage(error));
    } finally {
      setQuerying(false);
    }
  };

  const totalSize = useMemo(() => files.reduce((s, f) => s + f.size, 0), [files]);
  const doneResolved = phase.kind === 'done' ? phase.resolved : null;
  const notesTrimmed = releaseNotes.trim();

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile label="本地记录的版本" value={records.length} hint="仅本浏览器" />
        <StatTile label="最新记录版本" value={records[0]?.version ?? '—'} tone="info" />
        <StatTile
          label="平台登记的最新版本"
          value={latest ? (latest.needUpgrade ? latest.version : '（无）') : '—'}
          hint={latestError ?? '点下方「查询平台」'}
          tone={latestError ? 'danger' : undefined}
        />
        <StatTile label="登录态" value={usable ? '可用' : '未登录'} hint={session ? `租户 ${session.tenantId}` : '上传 / 发布 / 查询需要登录'} tone={usable ? 'success' : 'warning'} />
      </div>

      <Card
        title="上传新版本"
        extra={!usable && <Badge tone="warning">上传需要登录</Badge>}
      >
        <div
          className={`rounded-lg border-2 border-dashed p-6 text-center transition-colors ${
            dragOver ? 'border-brand-500 bg-brand-50' : 'border-neutral-300 bg-neutral-50'
          }`}
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
        >
          <p className="text-sm font-medium text-neutral-700">把 <code>release/desktop/</code> 下的三件套拖到这里</p>
          <p className="mt-1 text-xs text-neutral-500">
            <code>latest.yml</code> · <code>*.exe</code> · <code>*.exe.blockmap</code>。解析 latest.yml 校验版本后上传到 <code>app/release/win32/x64/{'{version}'}/</code>。
          </p>
          <label className="mt-3 inline-block">
            <input
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (!e.target.files) return;
                acceptFiles(e.target.files);
                // 允许再次选择同一批文件时仍触发 onChange
                e.target.value = '';
              }}
            />
            <span className="inline-flex h-9 cursor-pointer items-center rounded-md border border-neutral-300 bg-white px-4 text-sm font-medium text-neutral-900 hover:border-neutral-400">
              选择文件
            </span>
          </label>
        </div>

        {files.length > 0 && (
          <ul className="mt-3 space-y-1 text-sm">
            {files.map((f) => (
              <li key={f.name} className="flex items-center justify-between">
                <code className="text-xs">{f.name}</code>
                <span className="font-mono text-xs text-neutral-500">{formatBytes(f.size)}</span>
              </li>
            ))}
            <li className="flex items-center justify-between border-t border-neutral-100 pt-1">
              <span className="text-neutral-500">合计</span>
              <span className="font-mono text-xs text-neutral-500">{formatBytes(totalSize)}</span>
            </li>
          </ul>
        )}

        {phase.kind === 'error' && (
          <p className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{phase.message}</p>
        )}

        {phase.kind === 'ready' && (
          <div className="mt-4 rounded-md border border-brand-100 bg-brand-50 p-4 text-sm">
            <p className="font-medium text-brand-700">解析成功：版本 <code>{phase.resolved.manifest.version}</code></p>
            <ul className="mt-2 space-y-1">
              {phase.resolved.manifest.files.map((n) => (
                <li key={n} className="flex justify-between">
                  <code className="text-xs">app/release/win32/x64/{phase.resolved.manifest.version}/{n}</code>
                  <span className="font-mono text-xs text-neutral-500">{formatBytes(phase.sizes[n])}</span>
                </li>
              ))}
            </ul>
            <div className="mt-4 flex gap-2">
              <Button variant="primary" onClick={() => void upload()} disabled={!usable}>
                上传到 OSS
              </Button>
              <Button variant="tertiary" onClick={() => { setFiles([]); setPhase({ kind: 'idle' }); }}>
                取消
              </Button>
            </div>
            {!usable && <p className="mt-2 text-xs text-amber-700">请先在左侧登录；token 过期后需重新登录。</p>}
          </div>
        )}

        {phase.kind === 'uploading' && (
          <div className="mt-4 space-y-2 text-sm">
            {Object.values(phase.progress).map((p) => (
              <div key={p.fileName} className="flex items-center gap-2">
                <Badge tone={p.status === 'done' ? 'success' : p.status === 'failed' ? 'danger' : 'info'}>
                  {p.status === 'done' ? '已上传' : p.status === 'failed' ? '失败' : '上传中'}
                </Badge>
                <code className="text-xs">{p.objectKey}</code>
                {p.byteSize !== undefined && <span className="font-mono text-xs text-neutral-500">{formatBytes(p.byteSize)}</span>}
                {p.error && <span className="text-xs text-red-700">{p.error}</span>}
              </div>
            ))}
          </div>
        )}

        {phase.kind === 'done' && doneResolved && (
          <div className="mt-4 rounded-md border border-green-200 bg-green-50 p-4 text-sm text-green-800">
            <p className="font-medium">版本 {phase.resolved.manifest.version} 已上传</p>
            <ul className="mt-1 space-y-0.5">
              {phase.keys.map((k) => (<li key={k}><code className="text-xs">{k}</code></li>))}
            </ul>
          </div>
        )}
      </Card>

      {phase.kind === 'done' && doneResolved && (
        <Card
          title={`发布版本 ${doneResolved.manifest.version} 到客户端`}
          extra={<Badge tone="warning">不可逆</Badge>}
        >
          <p className="text-sm text-neutral-600">
            向平台登记该版本。发布后，所有开启自动更新的客户端会在下一次检查时收到推送（本版本 <strong>Agent 功能与钉钉通知默认开启</strong>）。
            只想给测试机用时，<strong>不要发布</strong>，直接把安装包拷给客户机。
          </p>
          <label className="mt-3 block text-sm font-medium text-neutral-700">发布说明（必填，客户端更新弹窗会展示）</label>
          <textarea
            value={releaseNotes}
            onChange={(e) => setReleaseNotes(e.target.value)}
            rows={3}
            placeholder="例：Agent 日志证据补全；主进程日志落盘"
            className="mt-1 w-full rounded-md border border-neutral-300 px-3 py-2 text-sm"
          />
          <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-1 text-sm md:grid-cols-2">
            <dt className="text-neutral-500">objectKey</dt>
            <dd className="break-all font-mono text-xs">app/release/win32/x64/{doneResolved.manifest.version}/{doneResolved.manifest.installerFileName}</dd>
            <dt className="text-neutral-500">sha512</dt>
            <dd className="break-all font-mono text-xs">{doneResolved.integrity.sha512}</dd>
            <dt className="text-neutral-500">fileSize</dt>
            <dd className="font-mono text-xs">{doneResolved.integrity.fileSize}</dd>
            <dt className="text-neutral-500">rolloutMode</dt>
            <dd className="font-mono text-xs">GLOBAL</dd>
          </dl>

          {publishPhase.kind === 'error' && (
            <p className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{publishPhase.message}</p>
          )}
          {publishPhase.kind === 'done' && (
            <p className="mt-3 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">已发布：{publishPhase.message}</p>
          )}

          <div className="mt-4 flex gap-2">
            <Button
              variant="primary"
              onClick={() => setPublishPhase({ kind: 'confirming' })}
              disabled={!usable || !notesTrimmed || publishPhase.kind === 'publishing' || publishPhase.kind === 'done'}
            >
              {publishPhase.kind === 'publishing' ? '发布中…' : '发布到客户端'}
            </Button>
            {!notesTrimmed && <span className="self-center text-xs text-neutral-500">先填写发布说明</span>}
          </div>
        </Card>
      )}

      {publishPhase.kind === 'confirming' && doneResolved && (
        <Modal
          title={<h2 className="text-lg font-semibold text-neutral-1000">确认发布 {doneResolved.manifest.version}？</h2>}
          onClose={() => setPublishPhase({ kind: 'idle' })}
        >
          <p className="mt-2 text-sm text-neutral-600">
            发布后<strong>无法撤回</strong>。所有开启自动更新的客户端会在下一次检查（启动时 / 每小时）下载并安装该版本。
          </p>
          <dl className="mt-4 space-y-1 rounded-md border border-neutral-200 bg-neutral-50 p-3 text-sm">
            <div className="flex gap-3"><dt className="w-24 shrink-0 text-neutral-500">版本</dt><dd className="font-mono">{doneResolved.manifest.version}</dd></div>
            <div className="flex gap-3"><dt className="w-24 shrink-0 text-neutral-500">对象键</dt><dd className="break-all font-mono text-xs">app/release/win32/x64/{doneResolved.manifest.version}/{doneResolved.manifest.installerFileName}</dd></div>
            <div className="flex gap-3"><dt className="w-24 shrink-0 text-neutral-500">网关</dt><dd className="break-all font-mono text-xs">{platformBaseUrl}</dd></div>
            <div className="flex gap-3"><dt className="w-24 shrink-0 text-neutral-500">发布说明</dt><dd className="whitespace-pre-wrap">{notesTrimmed}</dd></div>
          </dl>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="tertiary" onClick={() => setPublishPhase({ kind: 'idle' })}>
              取消
            </Button>
            <Button variant="error" onClick={() => void publish()}>
              确认发布 {doneResolved.manifest.version}
            </Button>
          </div>
        </Modal>
      )}

      <Card
        title="平台已登记的最新版本"
        extra={
          <div className="flex items-center gap-2">
            <input value={stationId} onChange={(e) => setStationId(e.target.value)} placeholder="stationId（工位标识）" className="h-8 w-56 rounded-md border border-neutral-300 px-2 text-sm" />
            <Button size="sm" variant="secondary" onClick={() => void queryLatest()} disabled={!usable || querying}>
              {querying ? '查询中…' : '查询平台'}
            </Button>
          </div>
        }
      >
        {latestError && <p className="text-sm text-red-700">{latestError}</p>}
        {latest && !latestError && (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
            <dt className="text-neutral-500">latestVersion</dt>
            <dd className="font-mono">{latest.needUpgrade ? latest.version : '（平台无登记）'}</dd>
            {latest.downloadDirectory && (<><dt className="text-neutral-500">downloadDirectory</dt><dd className="break-all font-mono text-xs">{latest.downloadDirectory}</dd></>)}
          </dl>
        )}
      </Card>

      <Card title="版本记录（本浏览器）">
        {records.length === 0 ? (
          <EmptyState title="还没有上传记录" hint="OSS 没有 list 接口，版本列表只记录在本浏览器上传过的版本。" />
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-neutral-500">
                <th className="py-1">版本</th>
                <th className="py-1">安装包</th>
                <th className="py-1 text-right">大小</th>
                <th className="py-1">上传时间</th>
                <th className="py-1">租户</th>
                <th className="py-1"></th>
              </tr>
            </thead>
            <tbody>
              {records.map((r) => (
                <tr key={r.version} className="border-t border-neutral-100 align-top">
                  <td className="py-1.5 font-mono font-medium">{r.version}</td>
                  <td className="py-1.5"><code className="text-xs">{r.installerFileName}</code></td>
                  <td className="py-1.5 text-right font-mono text-xs">{formatBytes(r.totalBytes)}</td>
                  <td className="py-1.5 font-mono text-xs">{r.uploadedAt.replace('T', ' ').slice(0, 19)}</td>
                  <td className="py-1.5 font-mono text-xs">{r.tenantId}</td>
                  <td className="py-1.5 text-right">
                    <Button size="sm" variant="tertiary" onClick={() => setRecords(sortReleasesDesc(removeLocalRelease(r.version)))}>
                      删除记录
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="mt-3 text-xs text-neutral-500">「删除记录」只移除本浏览器的记录，不影响 OSS 上已上传的对象，也不影响平台已发布的版本。</p>
      </Card>
    </div>
  );
}
