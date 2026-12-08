import { warnOnboardingStyle } from '../settings/assistant-style.js';
import { Button } from '@heroui/react/button';
import { useResultToast, FeedbackToast } from '../../ui/result-toast.js';
import { prefetchOnboardingConnections } from '../connections/connections.js';
import { transitionSetup } from './setup-transition.js';
import { hasSetup } from '../../app/desktop-presentation.js';
import {
  desktopBridge,
  desktopCodexBridge,
  windowsCodexBridge,
} from '../../host/desktop-bridge.js';
import { localizeChannelPresentation } from '@hh/plugin-sdk/browser';
import { desktopAgentName, desktopLanguage, t } from '../../i18n/locale.js';
import {
  HarnessSetupProgress,
  setupHarness,
  setupLabel,
  useHarnessSetup,
} from '../harnesses/harness-setup-progress.js';
import { LoadingLabel } from '../../ui/loading.js';
import { CodexAccountButtons } from '../harnesses/codex-account.js';
import { CliCode } from '../../ui/cli-code.js';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  runtimeKinds,
  type AccountSessionView,
  type ChatProfile,
  type RuntimeKind,
} from '@hh/contracts';
import { LocalNameForm } from '../accounts/account-form.js';
import { changeIdentity, useAccountLoginOptions } from '../accounts/accounts.js';
import { accountRequest, desktopIdentity } from '../../host/account-client.js';
import { client, runtimeConnection, runtimeRecoveryRevision } from '../../host/chat-client.js';
import {
  harnessLabels,
  runtimeIcons,
  type CodexCliProgress,
} from '../harnesses/harness-settings.js';
import { useScreenView } from '../../host/analytics.js';
import { SetupPage, SetupPrimaryLabel, SetupProgress } from './setup-frame.js';
import { EnvironmentProgress } from './installed-setup.js';
import { Icon, type IconName } from '../../ui/components.js';
import { useLaunchContent } from '../../app/launch-content.js';
import { onboardingKey, readOnboarding } from './onboarding-state.js';
import { useSetupScrollFade } from './setup-scroll-fade.js';
import './onboarding.css';
import { FirstLogin, FirstConnectors } from '../../app/desktop-presentation.js';

import { SetupAfterHarness } from './setup-after-harness.js';

const codexInstallSelection = Symbol('codex-install-selection');
const setupSteps = { welcome: 1, agent: 2, access: 3, models: 4 } as const;

async function onboardingCodexStatus() {
  const status = await client.codexInstallation(true);
  const signedIn = !['unknown', 'signedOut'].includes(status.loginStatus);
  return {
    state: !status.currentVersion
      ? ('missing' as const)
      : signedIn || !status.requiresLocalLogin
        ? ('ready' as const)
        : ('login' as const),
    canInstall: status.canRepair,
    detail: '',
    path: status.pendingPath ?? status.runningPath,
    version: status.currentVersion ?? '',
    signedIn,
    accountManageable: status.accountManageable,
    ...(status.localAccountKey ? { localAccountKey: status.localAccountKey } : {}),
    usingLocalAccount: status.loginStatus === 'localChatgpt',
    preferLocalAccount: status.preferLocalAccount,
  };
}

type AgentScan = {
  key: string;
  catalog: { kind: RuntimeKind; read: ReturnType<typeof client.profiles> }[];
  detection: ReturnType<typeof client.harnessInstallations>;
  codex: Promise<Awaited<ReturnType<typeof onboardingCodexStatus>> | undefined>;
  profiles: ChatProfile[];
  pendingKinds: RuntimeKind[];
  failedKinds: RuntimeKind[];
  installed?: Awaited<ReturnType<typeof client.harnessInstallations>>;
  codexResult?: Awaited<ReturnType<typeof onboardingCodexStatus>> | undefined;
  detectionDone: boolean;
  codexDone: boolean;
};
export function scanSelectionProfiles(
  readProfiles: typeof client.profiles = (...args) => client.profiles(...args),
): { kind: RuntimeKind; read: ReturnType<typeof client.profiles> }[] {
  const allProfiles = readProfiles(undefined, 'selection');
  return runtimeKinds.map((kind) => ({
    kind,
    read: allProfiles.then(
      (items) => items.filter((item) => item.kind === kind),
      () =>
        readProfiles(kind, 'selection').then((items) => items.filter((item) => item.kind === kind)),
    ),
  }));
}

export function beginAgentScan(
  key: string,
  native: boolean,
  deps: {
    readProfiles?: typeof client.profiles;
    readInstallations?: typeof client.harnessInstallations;
    readCodexStatus?: typeof onboardingCodexStatus;
  } = {},
): AgentScan {
  const readProfiles = deps.readProfiles ?? ((...args) => client.profiles(...args));
  const readInstallations = deps.readInstallations ?? (() => client.harnessInstallations());
  const readCodexStatus = deps.readCodexStatus ?? onboardingCodexStatus;
  const catalog = scanSelectionProfiles(readProfiles);
  const detection = readInstallations();
  const codex = native
    ? readCodexStatus().catch(async (error) => {
        if (!(await detection).canManage) return undefined;
        throw error;
      })
    : Promise.resolve(undefined);
  const snapshot: AgentScan = {
    key,
    catalog,
    detection,
    codex,
    profiles: [],
    pendingKinds: [...runtimeKinds],
    failedKinds: [],
    detectionDone: false,
    codexDone: !native,
  };
  for (const { kind, read } of catalog)
    void read
      .then(
        (items) => {
          snapshot.profiles.push(...items.filter((item) => item.kind === kind));
        },
        () => {
          snapshot.failedKinds.push(kind);
        },
      )
      .finally(() => {
        snapshot.pendingKinds = snapshot.pendingKinds.filter((item) => item !== kind);
      });
  void detection
    .then(
      (value) => {
        snapshot.installed = value;
      },
      () => {},
    )
    .finally(() => {
      snapshot.detectionDone = true;
    });
  void codex
    .then(
      (value) => {
        snapshot.codexResult = value;
      },
      () => {},
    )
    .finally(() => {
      snapshot.codexDone = true;
    });
  return snapshot;
}

export function OnboardingGate({
  session,
  onUpdated,
  children,
}: {
  session: AccountSessionView;
  onUpdated: (session: AccountSessionView) => void;
  children: ReactNode;
}) {
  const scan = useRef<AgentScan>(undefined);
  const [revision, setRevision] = useState(0);
  const key = onboardingKey(session);
  useEffect(() => {
    void prefetchOnboardingConnections().pending.catch(() => {});
    scan.current ??= beginAgentScan(
      JSON.stringify([desktopIdentity(), 0, 0]),
      Boolean(desktopCodexBridge()),
    );
  }, [key]);
  const [stage, setStage] = useState(() => readOnboarding(localStorage, key));
  useLaunchContent(stage === 'welcome');
  useScreenView(stage && Object.hasOwn(setupSteps, stage) ? 'onboarding_' + stage : undefined);
  const [lastSelection, setLastSelection] = useState<string>();
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key) setStage(readOnboarding(localStorage, key));
    };
    window.addEventListener('storage', sync);
    setStage(readOnboarding(localStorage, key));
    return () => window.removeEventListener('storage', sync);
  }, [key]);
  const preferredKind = runtimeKinds.find((kind) => kind === localStorage.getItem(key + ':kind'));
  const profileKey = key + ':profile';
  const preferredProfile = localStorage.getItem(profileKey) ?? '';
  const [reviewLogin, setReviewLogin] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);
  const [modelsBusy, setModelsBusy] = useState(false);
  if (hasSetup(session.account.providerId) && (stage === 'agent' || stage === 'connectors')) {
    const name = desktopAgentName(session.agent);
    if (reviewLogin)
      return (
        <FirstLogin name={name}>
          <button className="hh-first-start" onClick={() => setReviewLogin(false)}>
            {t('first.continue')}
          </button>
        </FirstLogin>
      );
    return (
      <FirstConnectors
        name={name}
        back={() => setReviewLogin(true)}
        enter={() => {
          localStorage.setItem(key, 'opening');
          location.hash = '#chat';
          setStage('opening');
        }}
      />
    );
  }
  function advance(next: 'welcome' | 'agent' | 'access' | 'models' | 'guide') {
    if (next === 'guide') {
      void desktopBridge()
        ?.postMessage({ method: 'finishOnboarding' })
        .catch(() => {});
      localStorage.removeItem(key + ':kind');
    }
    if (next === 'guide') localStorage.removeItem(profileKey);
    localStorage.setItem(key, next);
    if (next === 'guide') transitionSetup(() => setStage(next), true);
    else transitionSetup(() => setStage(next), false, true);
  }
  function renderStage() {
    if (stage === 'welcome')
      return (
        <AccountStep
          session={session}
          onBusyChange={setAccountBusy}
          onEnter={(updated) => {
            onUpdated(updated);
            advance('agent');
          }}
        />
      );
    if (stage === 'access' || stage === 'models')
      return (
        <SetupAfterHarness
          session={session}
          stage={stage}
          advance={advance}
          preferredKind={preferredKind}
          codexStatus={scan.current?.codex}
          preferredProfile={preferredProfile}
          modelsBusy={modelsBusy}
          onModelBusyChange={setModelsBusy}
        />
      );
    if (stage !== 'agent') return children;
    return (
      <AgentSelection
        agentName={desktopAgentName(session.agent)}
        scan={scan}
        revision={revision}
        recheck={() => setRevision((value) => value + 1)}
        onBack={(selection) => {
          setLastSelection(selection);
          advance('welcome');
        }}
        initialProfile={
          lastSelection || preferredProfile || localStorage.getItem(key + ':kind') || ''
        }
        onEnter={(profileId, kind) => {
          setLastSelection(undefined);
          if (kind) localStorage.setItem(key + ':kind', kind);
          else localStorage.removeItem(key + ':kind');
          if (profileId) localStorage.setItem(profileKey, profileId);
          else localStorage.removeItem(profileKey);
          advance('access');
        }}
      />
    );
  }
  if (stage !== 'welcome' && stage !== 'agent' && stage !== 'access' && stage !== 'models')
    return children;
  return (
    <SetupPage
      agentName={desktopAgentName(session.agent)}
      step={setupSteps[stage]}
      busy={accountBusy || modelsBusy}
      className={
        stage === 'welcome'
          ? 'onboarding'
          : stage === 'agent'
            ? 'onboarding onboarding-agent-select'
            : 'onboarding onboarding-agent-select setup-followup'
      }
    >
      {renderStage()}
    </SetupPage>
  );
}

function AccountStep({
  session,
  onEnter,
  onBusyChange,
}: {
  session: AccountSessionView;
  onEnter(session: AccountSessionView): void;
  onBusyChange(busy: boolean): void;
}) {
  const { options, error } = useAccountLoginOptions();
  return (
    <section className="onboarding-panel setup-stage-panel" aria-label={t('setup.askName')}>
      <SetupProgress step={1} />
      <div className="setup-step-body">
        <LocalNameForm
          initialName={session.account.displayName}
          transferGuest={options?.transferGuest}
          emailError={error}
          submitEmail={
            options && !options.items.some(({ exclusive }) => exclusive)
              ? ({ action, input }) => changeIdentity(action, input)
              : undefined
          }
          onBusyChange={onBusyChange}
          submit={async (displayName, voice) => {
            const identity = desktopIdentity();
            const updated =
              displayName === session.account.displayName
                ? session
                : await accountRequest('updateProfile', { displayName });
            if (desktopIdentity() !== identity) throw new Error('identity_changed');
            if (voice) {
              void client.changeReplyStyle({ key: 'voice', value: voice }).catch(() => {
                if (desktopIdentity() === identity) warnOnboardingStyle();
              });
            }
            onEnter(updated);
          }}
        />
      </div>
    </section>
  );
}

const prewarmedCodexIdentities = new Set<string>();

export function maybePrewarmStep2Codex({
  hasBridge,
  identity,
  codex,
  codexAction,
  selectedProfileId,
  selectedProfileKind,
  hasReadyCodex,
  prewarmed = prewarmedCodexIdentities,
  startDefault = (retry) => client.startDesktopDefault(retry),
}: {
  hasBridge: boolean;
  identity: string | null | undefined;
  codex: { state: 'ready' | 'missing' | 'failed' | 'login'; signedIn?: boolean } | undefined;
  codexAction: string | undefined;
  selectedProfileId?: string | undefined;
  selectedProfileKind: RuntimeKind | undefined;
  hasReadyCodex: boolean;
  prewarmed?: Set<string>;
  startDefault?: (retry: boolean) => Promise<unknown>;
}): boolean {
  if (!hasBridge) return false;
  if (codex?.state !== 'ready' || codex.signedIn !== true) return false;
  if (codexAction) return false;
  const targetsCodex = selectedProfileKind
    ? selectedProfileKind === 'codex' && selectedProfileId === 'codex'
    : hasReadyCodex;
  if (!targetsCodex) return false;
  const key = identity ?? '';
  if (prewarmed.has(key)) return false;
  prewarmed.add(key);
  void startDefault(false).catch(() => {});
  return true;
}

function AgentSelection({
  agentName,
  initialProfile,
  scan,
  revision,
  recheck,
  onBack,
  onEnter,
}: {
  agentName: string;
  initialProfile: string;
  scan: React.RefObject<AgentScan | undefined>;
  revision: number;
  recheck(): void;
  onBack(selection: string): void;
  onEnter(profileId?: string, kind?: RuntimeKind): void;
}) {
  const bridge = useRef(desktopCodexBridge()).current;
  const { showToast, toast } = useResultToast('default', 5000, {
    indicator: null,
    placement: 'top',
  });
  const list = useSetupScrollFade();
  const { reconnecting } = useSyncExternalStore(
    runtimeConnection.subscribe,
    runtimeConnection.getSnapshot,
  );
  const connectionRevision = runtimeRecoveryRevision();
  const [confirmedProfiles, setProfiles] = useState<ChatProfile[] | undefined>(
    scan.current?.profiles,
  );
  const profiles = confirmedProfiles ?? [];
  const [installed, setInstalled] = useState<Record<string, boolean>>(
    scan.current?.installed ?? {},
  );
  const [codex, setCodex] = useState<
    | {
        state: 'ready' | 'missing' | 'failed' | 'login';
        detail: string;
        canInstall: boolean;
        path?: string;
        version?: string;
        signedIn?: boolean;
        accountManageable: boolean;
        localAccountKey?: string;
        usingLocalAccount?: boolean;
        preferLocalAccount?: boolean;
      }
    | undefined
  >(scan.current?.codexResult);
  const [codexOpen, setCodexOpen] = useState(false);
  const [codexAction, setCodexAction] = useState<
    'install' | 'login' | 'choose' | 'local' | 'logout'
  >();
  const [codexError, setCodexError] = useState('');
  const codexActionPending = useRef(false);
  const recheckingLogin = useRef(false);
  const [codexProgress, setCodexProgress] = useState<CodexCliProgress | null>(null);
  useEffect(() => {
    const update = (event: Event) => {
      const progress = (event as CustomEvent<CodexCliProgress | null>).detail;
      if (codexActionPending.current && !progress) return;
      setCodexProgress(progress);
    };
    const eventName =
      bridge === windowsCodexBridge ? 'hh-windows-codex-progress' : 'hh-codex-cli-progress';
    window.addEventListener(eventName, update);
    return () => window.removeEventListener(eventName, update);
  }, [bridge]);
  const [unverified, setUnverified] = useState<RuntimeKind[]>(scan.current?.failedKinds ?? []);
  const [selection, setSelected] = useState<string | typeof codexInstallSelection>(initialProfile);
  const [failedKinds, setFailedKinds] = useState<RuntimeKind[]>([]);
  const [pendingKinds, setPendingKinds] = useState<readonly RuntimeKind[]>(
    scan.current?.pendingKinds ?? runtimeKinds,
  );
  const catalogPending = pendingKinds.length > 0;
  const [detectionPending, setDetectionPending] = useState(
    !scan.current?.detectionDone && Boolean(bridge),
  );
  const [codexPending, setCodexPending] = useState(!scan.current?.codexDone && Boolean(bridge));
  const setup = useHarnessSetup();
  const busy = Object.keys(setup.active).length > 0;
  const actionPending = useRef(false);
  const [error, setError] = useState('');
  const loading = catalogPending || detectionPending || codexPending;
  function checkingKind(kind: RuntimeKind) {
    return (
      pendingKinds.includes(kind) ||
      (kind === 'codex' && codexPending) ||
      ((kind === 'pi' || kind === 'openclaw' || kind === 'opencode') &&
        installed[kind] === undefined &&
        detectionPending)
    );
  }
  useLaunchContent(!checkingKind('codex'));
  const ready = profiles.filter(
    (item) =>
      !checkingKind(item.kind) &&
      installed[item.kind] !== false &&
      (item.availability === 'ready' || (item.kind === 'codex' && codex?.state === 'ready')) &&
      (item.kind !== 'codex' ||
        !bridge ||
        (!codexPending && !codex && !installed.canManage) ||
        codex?.state === 'ready'),
  );
  const selectable = [...ready];
  if (bridge && !checkingKind('codex') && codex?.state === 'login') {
    selectable.push(...profiles.filter((item) => item.kind === 'codex'));
  }
  const selected =
    selectable.find((item) =>
      selection === codexInstallSelection
        ? codexAction !== 'install' && item.kind === 'codex'
        : item.profileId === selection || item.kind === selection,
    )?.profileId ?? '';
  const identity = desktopIdentity();
  const hasDesktopBridge = Boolean(desktopCodexBridge());
  const selectedProfile = selected
    ? selectable.find((item) => item.profileId === selected)
    : undefined;
  const selectedProfileId = selectedProfile?.profileId;
  const selectedProfileKind = selectedProfile?.kind;
  const hasReadyCodex = ready.some((item) => item.kind === 'codex' && item.profileId === 'codex');
  useEffect(() => {
    maybePrewarmStep2Codex({
      hasBridge: hasDesktopBridge,
      identity,
      codex,
      codexAction,
      selectedProfileId,
      selectedProfileKind,
      hasReadyCodex,
    });
  }, [
    hasDesktopBridge,
    identity,
    codex,
    codexAction,
    selectedProfileId,
    selectedProfileKind,
    hasReadyCodex,
  ]);
  function goBack() {
    if (busy || codexAction) return;
    onBack(selected || (typeof selection === 'string' ? selection : initialProfile));
  }

  useEffect(() => {
    let active = true;
    const identity = desktopIdentity();
    const current = () => active && desktopIdentity() === identity;
    // Connection recovery is not a request to discard completed environment scans.
    const key = JSON.stringify([identity, revision, setup.revision]);
    if (scan.current?.key !== key) scan.current = beginAgentScan(key, Boolean(bridge));
    const snapshot = scan.current;
    setPendingKinds(snapshot.pendingKinds);
    setFailedKinds(snapshot.failedKinds);
    setDetectionPending(!snapshot.detectionDone);
    setCodexPending(!snapshot.codexDone);
    setUnverified([]);
    if (snapshot.installed) setInstalled(snapshot.installed);
    if (snapshot.codexResult) setCodex(snapshot.codexResult);
    setProfiles(snapshot.profiles);
    void Promise.all(
      snapshot.catalog.map(async ({ kind, read }) => {
        try {
          const items = await read;
          if (current())
            setProfiles((previous) => [
              ...(previous ?? []).filter((p) => p.kind !== kind),
              ...items.filter((p) => p.kind === kind),
            ]);
        } catch {
          if (current()) {
            setFailedKinds((previous) => [...previous, kind]);
            setProfiles((previous) => previous?.filter((p) => p.kind !== kind));
          }
        } finally {
          if (current()) setPendingKinds((previous) => previous.filter((item) => item !== kind));
        }
      }),
    );

    {
      const detection = snapshot.detection;
      void (async () => {
        try {
          const detected = await detection;
          if (current()) setInstalled(detected);
        } catch {
          if (!current()) return;
          setUnverified((previous) => [...previous, 'pi', 'codex', 'openclaw', 'opencode']);
        } finally {
          if (current()) setDetectionPending(false);
        }
      })();
      if (bridge)
        void (async () => {
          try {
            const status = await snapshot.codex;
            if (current()) setCodex(status);
          } catch {
            if (!current()) return;
            setUnverified((previous) => [...previous, 'codex']);
          } finally {
            if (current()) setCodexPending(false);
          }
        })();
    }
    return () => {
      active = false;
    };
  }, [revision, bridge, setup.revision]);
  useEffect(() => {
    setError('');
    setCodexError('');
  }, [connectionRevision]);
  const refreshCodex = useCallback(async () => {
    if (!bridge || !installed.canManage) return;
    const identity = desktopIdentity();
    scan.current = undefined;
    const status = await onboardingCodexStatus();
    if (desktopIdentity() !== identity) return;
    setCodex(status);
    setInstalled((current) => ({ ...current, codex: Boolean(status.version) }));
    if (status.state === 'ready' || status.state === 'login') {
      const items = await client.profiles('codex', 'selection');
      if (desktopIdentity() === identity) {
        setFailedKinds((previous) => previous.filter((kind) => kind !== 'codex'));
        setProfiles((previous) => [
          ...(previous ?? []).filter((item) => item.kind !== 'codex'),
          ...items,
        ]);
      }
    }
  }, [bridge, installed.canManage]);

  useEffect(() => {
    const refreshApplied = () => {
      if (!codexActionPending.current) void refreshCodex().catch(() => {});
    };
    window.addEventListener('hh-codex-cli-applied', refreshApplied);
    return () => {
      window.removeEventListener('hh-codex-cli-applied', refreshApplied);
    };
  }, [refreshCodex]);

  async function connect(kind: RuntimeKind) {
    if (
      actionPending.current ||
      (kind !== 'pi' && kind !== 'codex' && kind !== 'openclaw' && kind !== 'opencode')
    )
      return;
    actionPending.current = true;
    setError('');
    try {
      await setupHarness(kind, !!installed[kind]);
    } catch (error) {
      setError(
        t(
          error instanceof Error && error.message === 'harness_install_failed'
            ? 'settings.harnessSettings.installFailed'
            : 'settings.onboarding.setupIsUnconfirmedCheckThe',
        ),
      );
    } finally {
      actionPending.current = false;
    }
  }
  const windowsCliLogin = bridge === windowsCodexBridge && codex?.accountManageable === false;
  async function configureCodex(action: 'install' | 'login' | 'local' | 'logout', key?: string) {
    if (!bridge || !installed.canManage || codexActionPending.current || codexPending) return;
    codexActionPending.current = true;
    if (action === 'install') {
      setCodexOpen(true);
      if (codex?.state === 'missing') setSelected(codexInstallSelection);
    }
    setCodexAction(action);
    setCodexProgress(null);
    setCodexError('');
    try {
      if (action === 'install') {
        await client.installHarness('codex');
      } else if (action === 'login' && windowsCliLogin) {
        await bridge.postMessage({ method: 'loginCodex', identity: desktopIdentity() });
      } else {
        await bridge.postMessage({
          method: 'changeCodexAccount',
          mode: action === 'login' ? 'browser' : action,
          ...(action === 'local' ? { key } : {}),
          waitForActivation: true,
          identity: desktopIdentity(),
        });
      }
      await refreshCodex();
    } catch {
      if (action === 'login' && recheckingLogin.current) return;
      if (action === 'install')
        setSelected((current) => (current === codexInstallSelection ? '' : current));
      setCodexError(
        t(
          action === 'login'
            ? 'settings.onboarding.codexSignInFailed'
            : action === 'local' || action === 'logout'
              ? 'settings.codexAccount.failed'
              : 'settings.harnessSettings.couldNotRepairCodexCheck',
        ),
      );
    } finally {
      if (recheckingLogin.current) {
        recheckingLogin.current = false;
        recheck();
      }
      codexActionPending.current = false;
      setCodexAction(undefined);
      setCodexProgress(null);
    }
  }
  async function checkAgain() {
    if (codexAction !== 'login') {
      recheck();
      return;
    }
    if (recheckingLogin.current) return;
    recheckingLogin.current = true;
    try {
      await bridge!.postMessage({ method: 'cancelCodexLogin', identity: desktopIdentity() });
      // The original sign-in settles after the native process exits, then refreshes status.
    } catch {
      recheckingLogin.current = false;
      setCodexError(t('settings.onboarding.setupIsUnconfirmedCheckThe'));
    }
  }

  return (
    <section
      className="onboarding-panel setup-stage-panel"
      aria-label={t('settings.onboarding.selectAnAgent')}
    >
      {toast}
      <SetupProgress step={2} back={goBack} />
      <div className="setup-form harness-pick setup-step-body">
        <div className="auth-title setup-enter-0">
          <h2>
            {agentName}
            {t('settings.onboarding.chooseYourMainChatAgent')}
          </h2>
          <p role="status">
            {reconnecting
              ? t('desktop.chat.reconnecting')
              : ready.length
                ? t('settings.onboarding.foundReadyAgentsChooseOne', { length: ready.length })
                : loading
                  ? t('settings.onboarding.checkingAvailableAgents')
                  : t('settings.onboarding.noAgentIsReadyYet')}
          </p>
        </div>
        <div
          ref={list}
          className="harness-pick-list setup-enter-1"
          role="radiogroup"
          aria-label={t('settings.onboarding.mainChatAgent')}
        >
          {runtimeKinds.map((kind) => {
            const nativeCodex = kind === 'codex' && !!bridge && (!!codex || !!installed.canManage);
            const entries =
              nativeCodex && codex?.state === 'login'
                ? selectable.filter((item) => item.kind === 'codex').slice(0, 1)
                : ready.filter((item) => item.kind === kind);
            const progress = setup.active[kind];
            const managed = kind === 'openclaw' || kind === 'opencode';
            const supportsSetup = managed || kind === 'pi' || kind === 'codex';
            const installedCli = installed[kind];
            const checking = checkingKind(kind);
            const statusUnverified =
              failedKinds.includes(kind) ||
              (unverified.includes(kind) && installedCli === undefined);
            const unavailableLabel = checking
              ? 'settings.onboarding.checking'
              : statusUnverified
                ? 'settings.onboarding.unverified'
                : (nativeCodex && codex?.state === 'missing') || (managed && !installedCli)
                  ? 'settings.onboarding.notInstalled'
                  : profiles.some((item) => item.kind === kind) ||
                      (nativeCodex && codex?.state === 'failed')
                    ? 'settings.onboarding.needsConfiguration'
                    : 'settings.onboarding.disconnected';
            const renderRow = (item?: ChatProfile, showCodexControls = nativeCodex) => {
              const activeCodex = showCodexControls ? codex : undefined;
              const showSetupAction =
                !activeCodex &&
                supportsSetup &&
                !item &&
                installedCli !== undefined &&
                (installedCli || installed.canManage);
              const showInstallActionOnly =
                showSetupAction && installedCli === false && !checking && !statusUnverified;
              const applyingLocal = activeCodex?.state === 'login' && codexAction === 'local';
              const showSignedIn = activeCodex?.signedIn === true;
              const showLogin = activeCodex?.state === 'login' && !showSignedIn && !applyingLocal;
              const loginAccountKey =
                showLogin && !windowsCliLogin ? activeCodex.localAccountKey : undefined;
              const missingCli = activeCodex?.state === 'missing';
              const repairCli = activeCodex?.state === 'failed' && activeCodex.canInstall;
              const expanded = showCodexControls && codexOpen;
              const installingSelectedCodex =
                showCodexControls &&
                codexAction === 'install' &&
                selection === codexInstallSelection;
              const requiresInstall =
                !item &&
                supportsSetup &&
                !checking &&
                !statusUnverified &&
                !progress &&
                !codexAction &&
                (activeCodex ? missingCli : installedCli === false);
              const canSelect = Boolean(item || installingSelectedCodex);
              const hasHeaderAction = canSelect || Boolean(activeCodex) || requiresInstall;
              const checked =
                (item && selected === item.profileId) ||
                (showCodexControls && selection === codexInstallSelection);
              const contents = (
                <>
                  {kind === 'codex' ? (
                    <span className="harness-pick-codex-mark" aria-hidden="true">
                      <img src={runtimeIcons[kind]} alt="" />
                    </span>
                  ) : (
                    <img src={runtimeIcons[kind]} alt="" />
                  )}
                  <strong>
                    {harnessLabels[kind]}
                    {item && entries.length > 1 && <small>{item.profileId}</small>}
                  </strong>
                  {showSignedIn ? (
                    <small className="ready">{t('settings.codexAccount.signedIn')}</small>
                  ) : applyingLocal ? (
                    <small role="status">{t('settings.onboarding.checking')}</small>
                  ) : missingCli ? (
                    <small>{t('settings.onboarding.downloadCodexHint')}</small>
                  ) : item && !showLogin ? (
                    <small className="ready">{t('settings.onboarding.ready')}</small>
                  ) : !item && !showLogin && !progress && !showInstallActionOnly ? (
                    <small>{t(unavailableLabel)}</small>
                  ) : null}
                  {(item || installingSelectedCodex) && (
                    <span className="harness-pick-radio" aria-hidden="true" />
                  )}
                </>
              );
              if (item && !activeCodex)
                return (
                  <button
                    key={item.profileId}
                    type="button"
                    role="radio"
                    aria-checked={Boolean(checked)}
                    disabled={!!busy}
                    className="harness-pick-row"
                    onClick={() => setSelected(item.profileId)}
                  >
                    {contents}
                  </button>
                );

              return (
                <div
                  key={item?.profileId ?? kind}
                  className={expanded || progress ? 'harness-pick-expanded' : undefined}
                  onClickCapture={
                    showCodexControls && !busy && !checking
                      ? (event) => {
                          if (
                            missingCli &&
                            !item &&
                            event.target instanceof Element &&
                            event.target.closest('.harness-pick-choice')
                          )
                            return;
                          setSelected(item?.profileId ?? codexInstallSelection);
                        }
                      : undefined
                  }
                  data-selected={checked}
                >
                  <div
                    className={`harness-pick-row${canSelect ? '' : ' off'}${hasHeaderAction ? ' with-configure' : ''}`}
                  >
                    {hasHeaderAction ? (
                      <button
                        type="button"
                        role={canSelect ? 'radio' : undefined}
                        className="harness-pick-choice"
                        aria-checked={canSelect ? Boolean(checked) : undefined}
                        aria-label={
                          requiresInstall
                            ? t('settings.onboarding.installFirst', { name: harnessLabels[kind] })
                            : undefined
                        }
                        aria-expanded={canSelect || requiresInstall ? undefined : expanded}
                        aria-controls={
                          canSelect || requiresInstall ? undefined : 'onboarding-codex'
                        }
                        disabled={
                          !!busy || checking || applyingLocal || (canSelect && !item && !expanded)
                        }
                        onClick={() => {
                          if (requiresInstall) {
                            showToast(
                              t('settings.onboarding.installFirst', { name: harnessLabels[kind] }),
                            );
                            return;
                          }
                          if (expanded || !canSelect) setCodexOpen(!expanded);
                        }}
                      >
                        {contents}
                      </button>
                    ) : (
                      contents
                    )}
                    {showLogin && (
                      <Button
                        type="button"
                        variant="primary"
                        className="pill primary"
                        isDisabled={reconnecting || !!busy || !!codexAction || codexPending}
                        onPress={() =>
                          loginAccountKey
                            ? void configureCodex('local', loginAccountKey)
                            : void configureCodex('login')
                        }
                      >
                        {codexAction === 'login' || codexAction === 'local' ? (
                          <LoadingLabel>{t('settings.accountForm.signIn')}</LoadingLabel>
                        ) : (
                          t('settings.accountForm.signIn')
                        )}
                      </Button>
                    )}
                    {repairCli && codexAction !== 'install' && (
                      <Button
                        type="button"
                        variant="primary"
                        className="pill primary"
                        isDisabled={reconnecting || !!busy || !!codexAction || codexPending}
                        onPress={() => void configureCodex('install')}
                      >
                        {t('settings.installedSetup.repairOrReinstallCodex')}
                      </Button>
                    )}
                    {activeCodex ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="harness-row-action"
                        aria-expanded={expanded}
                        aria-controls="onboarding-codex"
                        isDisabled={!!busy}
                        onPress={() => setCodexOpen((open) => !open)}
                      >
                        {t('settings.onboarding.configure')}
                      </Button>
                    ) : showSetupAction ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="harness-row-action"
                        isDisabled={!!busy || reconnecting || detectionPending}
                        onPress={() => void connect(kind)}
                      >
                        {progress ? (
                          <LoadingLabel>{setupLabel(progress)}</LoadingLabel>
                        ) : (
                          t(
                            installedCli
                              ? 'settings.onboarding.connect'
                              : 'settings.harnessSettings.installCli',
                          )
                        )}
                      </Button>
                    ) : null}
                  </div>
                  {progress && (
                    <div className="harness-pick-drawer">
                      <HarnessSetupProgress progress={progress} />
                    </div>
                  )}
                  {expanded && (
                    <div id="onboarding-codex" className="harness-pick-drawer">
                      {codexAction === 'install' ? (
                        codexProgress ? (
                          <EnvironmentProgress progress={codexProgress} />
                        ) : (
                          <LoadingLabel>
                            {t('settings.installedSetup.installingCodex')}
                          </LoadingLabel>
                        )
                      ) : codexPending ? (
                        <LoadingLabel>
                          {t('settings.installedSetup.checkingTheCodexEnvironment')}
                        </LoadingLabel>
                      ) : (
                        <>
                          {activeCodex?.path && activeCodex.version && (
                            <dl className="harness-pick-cli-details">
                              <dt>{t('settings.codexAccount.cliPath')}</dt>
                              <dd>
                                <CliCode>{activeCodex.path}</CliCode>
                              </dd>
                              <dt>{t('settings.onboarding.codexCliVersion')}</dt>
                              <dd>
                                <CliCode inline>{activeCodex.version}</CliCode>
                              </dd>
                            </dl>
                          )}
                          {(showSignedIn || showLogin) && !windowsCliLogin && (
                            <div className="onboarding-account-actions">
                              <CodexAccountButtons
                                local={activeCodex?.usingLocalAccount === true}
                                signedIn={showSignedIn}
                                localKey={activeCodex?.localAccountKey}
                                disabled={reconnecting || !!busy || !!codexAction}
                                onLocal={(key) => void configureCodex('local', key)}
                                onBrowser={() => void configureCodex('login')}
                                onLogout={() => void configureCodex('logout')}
                              />
                              {codexAction === 'login' && (
                                <LoadingLabel>
                                  {t('settings.codexAccount.waitBrowser')}
                                </LoadingLabel>
                              )}
                            </div>
                          )}
                          {codexAction === 'local' && (
                            <p role="status">{t('settings.codexAccount.usingLocal')}</p>
                          )}
                          {activeCodex?.state === 'failed' && activeCodex.detail && (
                            <p>{activeCodex.detail}</p>
                          )}
                          {missingCli && (
                            <div className="harness-pick-account-actions">
                              {activeCodex.canInstall && (
                                <Button
                                  type="button"
                                  variant="primary"
                                  className="pill primary"
                                  isDisabled={reconnecting || !!busy || !!codexAction}
                                  onPress={() => void configureCodex('install')}
                                >
                                  {t('settings.version.downloadNow')}
                                </Button>
                              )}
                            </div>
                          )}
                        </>
                      )}
                      {codexError && <FeedbackToast tone="danger">{codexError}</FeedbackToast>}
                    </div>
                  )}
                  {showCodexControls && !expanded && codexError && (
                    <FeedbackToast tone="danger">{codexError}</FeedbackToast>
                  )}
                </div>
              );
            };
            if (checking && !entries.length && !progress && !codexAction)
              return (
                <div key={kind} className="harness-pick-row off" aria-busy="true">
                  <img src={runtimeIcons[kind]} alt="" />
                  <strong>{harnessLabels[kind]}</strong>
                  <small role="status">
                    <LoadingLabel>{t('settings.onboarding.checking')}</LoadingLabel>
                  </small>
                </div>
              );
            return entries.length
              ? entries.map((item, index) => renderRow(item, nativeCodex && index === 0))
              : renderRow();
          })}
        </div>
        <p className="harness-pick-note setup-enter-2">
          {t('settings.onboarding.otherConnectedAgentsStayAvailable')}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="account-link harness-pick-recheck"
            isDisabled={!!busy || loading || (!!codexAction && codexAction !== 'login')}
            onPress={() => void checkAgain()}
          >
            {t('settings.onboarding.checkAgain')}
          </Button>
        </p>
        {!reconnecting && unverified.length > 0 && (
          <FeedbackToast blocking>{t('settings.onboarding.someLocalAgentsCouldNot')}</FeedbackToast>
        )}
        {!reconnecting && (error || (!loading && failedKinds.length === runtimeKinds.length)) && (
          <FeedbackToast tone="danger">
            {error || t('settings.onboarding.couldNotVerifyAgentStatus')}
          </FeedbackToast>
        )}
        <footer className="setup-nav-actions setup-enter-3">
          <Button
            type="button"
            variant="ghost"
            className="account-link setup-back-action"
            isDisabled={!!busy || Boolean(codexAction)}
            onPress={goBack}
          >
            {t('setup.back')}
          </Button>
          <Button
            type="button"
            variant="primary"
            className="pill primary auth-submit"
            isDisabled={reconnecting || !!busy || !selected}
            onPress={() =>
              onEnter(selected, selectable.find((entry) => entry.profileId === selected)?.kind)
            }
          >
            <SetupPrimaryLabel>{t('settings.accountForm.next')}</SetupPrimaryLabel>
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="account-link"
            isDisabled={!!busy}
            onPress={() => onEnter()}
          >
            {t('setup.skip')}
          </Button>
        </footer>
      </div>
    </section>
  );
}

function WelcomeAction({
  title,
  description,
  icon,
  done = false,
  onClick,
}: {
  title: string;
  description: string;
  icon: IconName;
  done?: boolean;
  onClick(): void;
}) {
  return (
    <li>
      <button type="button" className="welcome-action" onClick={onClick}>
        <Icon name={icon} />
        <span className="welcome-action-copy">
          <strong>{title}</strong>
          <span>{description}</span>
        </span>
        <span className="welcome-action-indicator" data-done={done}>
          <Icon name={done ? 'check' : 'chevron'} />
        </span>
      </button>
    </li>
  );
}

export function OnboardingCard({
  session,
  active,
  hasGoal,
  onNavigate,
  onCompose,
  onGoal,
  onDismiss,
}: {
  session: AccountSessionView;
  active: boolean;
  hasGoal: boolean;
  onNavigate(page: string): void;
  onCompose(text: string): void;
  onGoal(): void;
  onDismiss(): void;
}) {
  const key = onboardingKey(session);
  const [connections, setConnections] = useState<Awaited<ReturnType<typeof client.connections>>>(
    [],
  );
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active) return;
    let current = true;
    void client.connections().then(
      (items) => {
        if (current) {
          setConnections(items.filter((item) => item.state === 'connected'));
          setError('');
        }
      },
      () => {
        if (current) {
          setConnections([]);
          setError(t('settings.onboarding.couldNotReadConnectionStatus'));
        }
      },
    );
    return () => {
      current = false;
    };
  }, [active, key]);
  const language = desktopLanguage();
  const connectedApps = [
    ...new Set(
      connections.map((item) => localizeChannelPresentation(item.presentation, language).name),
    ),
  ];
  return (
    <section className="onboarding-card" aria-label={t('settings.onboarding.getStarted')}>
      <p className="bubble assistant onboarding-intro">
        {t('settings.onboarding.welcomeGreeting', { name: desktopAgentName(session.agent) })}
      </p>
      <div className="welcome-choices">
        <div className="welcome-choices-heading">
          <strong>{t('settings.onboarding.startQuestion')}</strong>
          <button
            type="button"
            className="welcome-dismiss"
            onClick={onDismiss}
            aria-label={t('settings.onboarding.dismiss')}
            data-ui-tooltip={t('settings.onboarding.dismiss')}
          >
            <Icon name="close" />
          </button>
        </div>
        <ul>
          <WelcomeAction
            title={t(
              connectedApps.length
                ? 'settings.onboarding.viewConnections'
                : 'settings.onboarding.connectSource',
            )}
            description={
              error ||
              (connectedApps.length
                ? t('settings.onboarding.connectedApps', {
                    names: new Intl.ListFormat(language).format(connectedApps),
                  })
                : t('settings.onboarding.connectWorkSources'))
            }
            done={connectedApps.length > 0}
            icon="plug-connection"
            onClick={() => onNavigate('connections')}
          />
          <WelcomeAction
            title={t('settings.onboarding.writeUpdate')}
            description={t('settings.onboarding.shareYourPrioritiesUpcomingPlans')}
            icon="chat"
            onClick={() => onCompose(t('settings.onboarding.updateDraft'))}
          />
          <WelcomeAction
            title={t(hasGoal ? 'settings.onboarding.viewGoals' : 'settings.onboarding.seeIdeas')}
            description={t(
              hasGoal
                ? 'settings.onboarding.goalCreated'
                : 'settings.onboarding.pickSomethingToFollowOver',
            )}
            icon="goals"
            done={hasGoal}
            onClick={onGoal}
          />
        </ul>
      </div>
    </section>
  );
}
