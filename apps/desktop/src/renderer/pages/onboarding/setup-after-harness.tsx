import { Button } from '@heroui/react/button';
import { Chip } from '@heroui/react/chip';
import { FeedbackToast } from '../../ui/result-toast.js';
import { beginSetupWelcome } from './setup-transition.js';
import { LoadingLabel } from '../../ui/loading.js';
import { SetupModelStatus } from './setup-model-card.js';
import { Icon } from '../../ui/components.js';
import { ModelSettingsPanel } from '../models/model-settings.js';
import { desktopIdentity } from '../../host/account-client.js';
import { SetupPage, SetupPrimaryLabel, SetupProgress } from './setup-frame.js';
import { useEffect, useMemo, useState } from 'react';
import type {
  AccountSessionView,
  ChatProfile,
  CodexInstallationStatus,
  RuntimeKind,
  RuntimeModel,
  RuntimeModelSelection,
  SaveEventProcessingSettings,
} from '@hh/contracts';
import { client } from '../../host/chat-client.js';
import {
  ConnectionsPanel,
  useChannelAuthorization,
  useConnectorCliStatus,
} from '../connections/connections.js';
import { usePluginUi } from '../plugins/plugin-ui.js';
import { DecisionSettingsPanel } from '../settings/decisions/decision-settings.js';
import { SettingsFormGroup, SettingsFormLabel } from '../settings/settings-form-row.js';
import { UiSelect } from '../../ui/ui-select.js';
import { desktopBridge, desktopCodexBridge } from '../../host/desktop-bridge.js';
import { notificationStatus, openNotificationPermissions } from '../../host/native-channels.js';
import { modelKey } from '../models/model-catalog.js';
import { desktopAgentName, t } from '../../i18n/locale.js';
import { useLaunchContent } from '../../app/launch-content.js';
import { onboardingKey } from './onboarding-state.js';
import { useSetupScrollFade } from './setup-scroll-fade.js';
import './setup-after-harness.css';

function NotificationAccess() {
  const [disk, setDisk] = useState('');
  const [error, setError] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    async function check() {
      const db = await notificationStatus()
        .then((s) => s.notificationDatabase)
        .catch(() => 'unknown');
      if (!active) return;
      setDisk(db);
    }
    void check();
    const focus = () => refresh((n) => n + 1);
    window.addEventListener('focus', focus);
    return () => {
      active = false;
      window.removeEventListener('focus', focus);
    };
  }, [revision]);
  const readable = disk === 'readable';
  const unavailable = disk === 'permissionOrDatabaseUnavailable';
  const status = readable
    ? 'setup.canRead'
    : unavailable
      ? 'setup.cannotRead'
      : !disk
        ? 'settings.onboarding.checking'
        : disk === 'unsupportedSchema'
          ? 'settings.connections.unsupported'
          : 'setup.unknown';
  return (
    <SettingsFormGroup className="setup-suite setup-enter-1">
      <SettingsFormLabel as="h3">{t('setup.permissionTitle')}</SettingsFormLabel>
      <div className="setup-permission">
        <span className="permission-icon">
          <Icon name="storage" />
        </span>
        <div>
          <div className="setup-permission-title">
            <strong>{t('setup.disk')}</strong>
            <Chip
              role="status"
              size="sm"
              variant="soft"
              color={readable ? 'success' : unavailable ? 'danger' : 'default'}
            >
              <Chip.Label>{t(status)}</Chip.Label>
            </Chip>
          </div>
          <p>{t('setup.readHint')}</p>
        </div>
        <Button
          className="pill"
          variant="secondary"
          aria-label={t('setup.disk') + ' · ' + t('setup.settings')}
          onPress={() => {
            setError(false);
            void openNotificationPermissions().catch(() => setError(true));
          }}
        >
          {t('setup.settings')}
        </Button>
      </div>
      {error && <FeedbackToast blocking>{t('setup.permissionError')}</FeedbackToast>}
    </SettingsFormGroup>
  );
}

function AccessStep({
  session,
  pendingRuntime,
}: {
  session: AccountSessionView;
  pendingRuntime?: boolean;
}) {
  const scroll = useSetupScrollFade();
  return (
    <div ref={scroll} className="setup-followup-scroll setup-access-scroll">
      {desktopBridge() && <NotificationAccess />}
      {pendingRuntime ? (
        <SettingsFormGroup className="setup-suite setup-enter-2">
          <SettingsFormLabel as="h3">{t('settings.nav.connections')}</SettingsFormLabel>
          <p role="status">{t('first.loading')}</p>
        </SettingsFormGroup>
      ) : (
        <AccessConnections session={session} />
      )}
    </div>
  );
}

function AccessConnections({ session }: { session: AccountSessionView }) {
  const [cache] = useState({});
  const authorization = useChannelAuthorization();
  const connectorCli = useConnectorCliStatus(session.agent.agentId);
  const plugins = usePluginUi();
  return (
    <SettingsFormGroup className="setup-suite setup-connections-suite setup-enter-2">
      <ConnectionsPanel
        onboarding
        cache={cache}
        authorization={authorization}
        connectorCli={connectorCli}
        session={session}
        plugins={plugins.items}
        navigate={(page) => {
          location.hash = '#' + page;
        }}
      />
    </SettingsFormGroup>
  );
}

export function resolveSetupProfile(
  profiles: readonly ChatProfile[],
  mainRuntimeProfileId: string | undefined,
  preferredProfile: string,
  preferredKind?: RuntimeKind,
) {
  const ready = profiles.filter((p) => p.availability === 'ready');
  const profileId = preferredProfile || (preferredKind ? undefined : mainRuntimeProfileId);
  return profileId
    ? profiles.find((p) => p.profileId === profileId)
    : preferredKind
      ? (ready[0] ?? profiles[0])
      : (ready.find((p) => p.kind === 'codex') ?? ready[0]);
}

export async function prewarmSetupCodex({
  access,
  pendingRuntime,
  hasBridge,
  preferredKind,
  preferredProfile,
  codexStatus,
  readModels,
  isCurrent = () => true,
  readCodexInstallation = (selectedOnly = false) => client.codexInstallation(selectedOnly),
  readMainConversation = () => client.mainConversation(),
  readProfiles = (kind?: RuntimeKind, desktopMain?: boolean | 'selection', profileId?: string) =>
    client.profiles(kind, desktopMain, profileId),
  startDesktopDefault = (retry: boolean) => client.startDesktopDefault(retry),
}: {
  access: boolean;
  pendingRuntime?: boolean | undefined;
  hasBridge: boolean;
  preferredKind?: RuntimeKind | undefined;
  preferredProfile: string;
  codexStatus?: Promise<{ signedIn: boolean } | undefined> | undefined;
  readModels: (revision: number) => Promise<unknown>;
  isCurrent?: (() => boolean) | undefined;
  readCodexInstallation?: (
    selectedOnly?: boolean,
  ) => Promise<Pick<CodexInstallationStatus, 'currentVersion' | 'loginStatus'>>;
  readMainConversation?: () => Promise<{ runtimeProfileId?: string | undefined }>;
  readProfiles?: typeof client.profiles;
  startDesktopDefault?: (retry: boolean) => Promise<unknown>;
}): Promise<boolean> {
  if (!access || pendingRuntime || !hasBridge) return false;
  if (preferredKind && preferredKind !== 'codex' && !preferredProfile) return false;
  const signedIn = await (codexStatus
    ? codexStatus.then((status) => status?.signedIn)
    : readCodexInstallation(true).then(
        (status) =>
          !!status.currentVersion &&
          status.loginStatus !== 'unknown' &&
          status.loginStatus !== 'signedOut',
      ));
  if (!isCurrent() || !signedIn) return false;
  const [main, profiles] = await Promise.all([
    readMainConversation(),
    readProfiles(preferredKind, 'selection', preferredProfile || undefined),
  ]);
  if (!isCurrent()) return false;
  const target = resolveSetupProfile(
    profiles,
    main.runtimeProfileId,
    preferredProfile,
    preferredKind,
  );
  if (target?.kind !== 'codex' || target.profileId !== 'codex') return false;
  void startDesktopDefault(false).catch(() => {});
  void readModels(0).catch(() => {});
  return true;
}

async function readSetupModels(preferredProfile: string, preferredKind?: RuntimeKind) {
  const [main, profiles] = await Promise.all([
    client.mainConversation(),
    client.profiles(preferredKind, true, preferredProfile || undefined),
  ]);
  const profile = resolveSetupProfile(
    profiles,
    main.runtimeProfileId,
    preferredProfile,
    preferredKind,
  );
  if (!profile) throw Error();
  const models = (await client.models(profile.profileId)).filter((m) => m.available !== false);
  return { main, profile, models };
}

function ModelsStep({
  readModels,
  preferredKind,
  preferredProfile,
  draftKey,
  onBusyChange,
  back,
  finish,
}: {
  preferredKind?: RuntimeKind | undefined;
  preferredProfile: string;
  readModels(revision: number): ReturnType<typeof readSetupModels>;
  draftKey: string;
  onBusyChange(busy: boolean): void;
  back(): void;
  finish(): void;
}) {
  const [catalog, setCatalog] = useState<{ profileId: string; models: RuntimeModel[] }>();
  const [kind, setKind] = useState('');
  const [processing, setProcessing] = useState<SaveEventProcessingSettings>();
  const [editingMain, setEditingMain] = useState(false);
  const [choice, setChoice] = useState('');
  const [revision, retry] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    async function load() {
      setError('');
      const { main, profile, models } = await readModels(revision);
      if (!active) return;
      setKind(profile.kind);
      const luna =
        profile.kind === 'codex' &&
        (models.find((m) => m.source === 'native' && /(?:^|[-/ ])luna(?:$|[-/ ])/i.test(m.id)) ??
          models.find((m) => /(?:^|[-/ ])luna(?:$|[-/ ])/i.test(m.id)));
      const previous = models.find(
        (m) => main.runtimeModel && modelKey(m) === modelKey(main.runtimeModel),
      );
      const draft = localStorage.getItem(draftKey + encodeURIComponent(profile.profileId));
      const selected =
        models.find((m) => modelKey(m) === draft) ??
        previous ??
        (luna || models.find((m) => m.isDefault) || models[0]);
      setCatalog({ profileId: profile.profileId, models });
      setChoice(selected ? modelKey(selected) : '');
    }
    void load().catch(() => {
      if (active) setError(t('desktop.chat.modelListUnavailable'));
    });
    return () => {
      active = false;
    };
  }, [revision, readModels, draftKey]);

  async function applySelection(profileId: string, model: RuntimeModelSelection | null) {
    if (busy) return;
    const welcome = beginSetupWelcome();
    if (!profileId) {
      finish();
      return;
    }
    const identity = desktopIdentity();
    setBusy(true);
    onBusyChange(true);
    setError('');
    try {
      for (let attempt = 0; ; attempt++) {
        if (desktopIdentity() !== identity) throw new Error('identity_changed');
        try {
          const main = await client.mainConversation();
          if (desktopIdentity() !== identity) throw new Error('identity_changed');
          if (
            main.runtimeProfileId !== profileId ||
            (model && (!main.runtimeModel || modelKey(main.runtimeModel) !== modelKey(model)))
          ) {
            const saved = await client.selectRuntime(main.conversationId, { profileId, model });
            if (
              saved.profileId !== profileId ||
              (model && (!saved.model || modelKey(saved.model) !== modelKey(model)))
            )
              throw new Error('runtime_selection_mismatch');
          }
          break;
        } catch (cause) {
          const code = cause instanceof Error ? cause.message : String(cause);
          if (
            !desktopBridge() ||
            attempt >= 8 ||
            !['service_unavailable', 'gateway_http_503'].includes(code)
          )
            throw cause;
          await new Promise((resolve) => setTimeout(resolve, 750));
        }
      }
      if (model && processing) await client.saveEventProcessing(processing);
      localStorage.removeItem(draftKey + encodeURIComponent(profileId));
      finish();
    } catch {
      welcome.cancel();
      setError(t('setup.saveFailed'));
    } finally {
      setBusy(false);
      onBusyChange(false);
    }
  }

  async function saveMain() {
    const model = catalog?.models.find((m) => modelKey(m) === choice);
    if (!catalog || !model) return;
    const { id, provider, configurationId, accountProviderId } = model;
    await applySelection(catalog.profileId, {
      id,
      ...(provider && { provider }),
      ...(configurationId && { configurationId }),
      ...(accountProviderId && { accountProviderId }),
    });
  }
  const chosen = catalog?.models.find((m) => modelKey(m) === choice);
  return (
    <>
      <div className="setup-followup-scroll setup-models-scroll">
        <section className="setup-suite setup-main-picker setup-enter-1">
          <header>
            <strong>{t('setup.mainModel')}</strong>
            {(kind === 'codex' || kind === 'pi') && (
              <Button
                type="button"
                variant="ghost"
                className="account-link"
                aria-haspopup="dialog"
                onPress={() => setEditingMain(true)}
              >
                {t('settings.modelSettings.customModels')}
              </Button>
            )}
            <SetupModelStatus ready={Boolean(chosen && !error)} />
          </header>
          {catalog?.models.length ? (
            <UiSelect
              label={t('setup.mainModel')}
              appearance="compact"
              value={choice}
              disabled={busy}
              onChange={(value) => {
                setChoice(value);
                localStorage.setItem(draftKey + encodeURIComponent(catalog.profileId), value);
              }}
              options={catalog.models.map((m) => ({
                value: modelKey(m),
                label: [
                  m.vendor ||
                    m.sourceName ||
                    m.catalogSource?.label ||
                    m.provider ||
                    (kind === 'codex' ? 'OpenAI' : ''),
                  m.name,
                ]
                  .filter(Boolean)
                  .join(' · '),
              }))}
            />
          ) : (
            !error &&
            (catalog ? (
              <FeedbackToast blocking>{t('desktop.chat.noModels')}</FeedbackToast>
            ) : (
              <p role="status">{t('desktop.chat.loading')}</p>
            ))
          )}
          {error && <FeedbackToast blocking>{error}</FeedbackToast>}
          {(error || catalog?.models.length === 0) && (
            <Button className="account-link" variant="ghost" onPress={() => retry((n) => n + 1)}>
              {t('settings.onboarding.checkAgain')}
            </Button>
          )}
        </section>
        {editingMain && (kind === 'codex' || kind === 'pi') && (
          <ModelSettingsPanel
            dialog={{ onClose: () => setEditingMain(false) }}
            protocols={kind === 'codex' ? ['responses'] : ['responses', 'chat-completions']}
            onChanged={() => retry((n) => n + 1)}
          />
        )}
        <DecisionSettingsPanel onDraft={setProcessing} />
      </div>
      <footer className="setup-final-actions setup-enter-3">
        <Button
          type="button"
          variant="ghost"
          className="account-link setup-back-action"
          isDisabled={busy}
          onPress={back}
        >
          {t('setup.back')}
        </Button>
        <Button
          className="pill primary"
          variant="primary"
          aria-busy={busy}
          isDisabled={!choice || busy}
          onPress={() => void saveMain()}
        >
          {busy ? (
            <LoadingLabel>{t('setup.starting')}</LoadingLabel>
          ) : (
            <SetupPrimaryLabel>{t('setup.saveEnter')}</SetupPrimaryLabel>
          )}
        </Button>
        <Button
          className="account-link"
          variant="ghost"
          isDisabled={busy}
          onPress={() =>
            void applySelection(preferredKind ? (catalog?.profileId ?? '') : preferredProfile, null)
          }
        >
          {t('setup.skip')}
        </Button>
      </footer>
    </>
  );
}

export function SetupAfterHarness({
  session,
  stage,
  pendingRuntime,
  codexStatus,
  preferredKind,
  preferredProfile,
  advance,
  modelsBusy,
  onModelBusyChange,
}: {
  session: AccountSessionView;
  stage: 'access' | 'models';
  pendingRuntime?: boolean;
  codexStatus?: Promise<{ signedIn: boolean } | undefined> | undefined;
  preferredKind?: RuntimeKind | undefined;
  preferredProfile: string;
  advance(next: 'welcome' | 'agent' | 'access' | 'models' | 'guide'): void;
  modelsBusy: boolean;
  onModelBusyChange(busy: boolean): void;
}) {
  useLaunchContent(true);
  const access = stage === 'access';
  const readModels = useMemo(() => {
    let cached: { revision: number; result: ReturnType<typeof readSetupModels> } | undefined;
    return (revision: number) => {
      if (cached?.revision === revision) return cached.result;
      const result = readSetupModels(preferredProfile, preferredKind);
      cached = { revision, result };
      void result.catch(() => {
        if (cached?.result === result) cached = undefined;
      });
      return result;
    };
  }, [
    preferredProfile,
    preferredKind,
    session.account.tenantId,
    session.account.accountId,
    session.agent.agentId,
  ]);
  useEffect(() => {
    if (!access || pendingRuntime || !desktopCodexBridge()) return;
    if (preferredKind && preferredKind !== 'codex' && !preferredProfile) return;
    let current = true;
    void prewarmSetupCodex({
      access,
      pendingRuntime,
      hasBridge: true,
      preferredKind,
      preferredProfile,
      codexStatus,
      readModels,
      isCurrent: () => current,
    }).catch(() => {});
    return () => {
      current = false;
    };
  }, [access, pendingRuntime, preferredKind, preferredProfile, codexStatus, readModels]);
  const step = access ? 3 : 4;
  return (
    <SetupPage agentName={desktopAgentName(session.agent)} step={step} busy={modelsBusy}>
      <section className="onboarding-panel setup-stage-panel setup-followup-content" key={stage}>
        <SetupProgress
          step={step}
          {...(!modelsBusy && {
            back: (previous) =>
              advance(previous === 1 ? 'welcome' : previous === 2 ? 'agent' : 'access'),
          })}
        />
        <div className="setup-step-body">
          <div className="auth-title setup-enter-0">
            <h2>{t(access ? 'setup.access' : 'setup.models')}</h2>
          </div>
          {access ? (
            <AccessStep session={session} {...(pendingRuntime && { pendingRuntime })} />
          ) : pendingRuntime ? (
            <p role="status">{t('first.loading')}</p>
          ) : (
            <ModelsStep
              readModels={readModels}
              preferredKind={preferredKind}
              preferredProfile={preferredProfile}
              draftKey={onboardingKey(session) + ':model:'}
              onBusyChange={onModelBusyChange}
              back={() => advance('access')}
              finish={() => advance('guide')}
            />
          )}
          {access && (
            <footer className="setup-enter-3">
              <Button
                type="button"
                variant="ghost"
                className="account-link setup-back-action"
                onPress={() => advance('agent')}
              >
                {t('setup.back')}
              </Button>
              <Button className="pill primary" variant="primary" onPress={() => advance('models')}>
                <SetupPrimaryLabel>{t('settings.accountForm.next')}</SetupPrimaryLabel>
              </Button>
              <Button className="account-link" variant="ghost" onPress={() => advance('models')}>
                {t('setup.skip')}
              </Button>
            </footer>
          )}
        </div>
      </section>
    </SetupPage>
  );
}
