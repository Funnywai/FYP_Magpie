import { captureRequestSchema, type ItemDetailResponse } from '@magpie/shared';
import { useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import { useEffect, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';

import { useAuth } from '../auth/AuthProvider';
import { BottomSheet } from '../components/BottomSheet';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { StatusPill } from '../components/StatusPill';
import { Tag } from '../components/Tag';
import { Txt } from '../components/Txt';
import { useLang } from '../i18n/LangProvider';
import { ApiClientError, submitCapture } from '../lib/api';
import type { RootNav, RootParamList } from '../navigation/types';
import { pollCapture } from '../state/capture-poll';
import { failureFor } from '../state/item-mapper';
import { useItems } from '../state/ItemsProvider';
import {
  classifySubmitFailure,
  closeShouldReload,
  isSubmitAbort,
  terminalNotice,
} from '../state/share-flow';
import {
  SubmissionPersistenceError,
  submitCaptureWithIdentity,
} from '../state/share-submission';
import { secureSubmissionStore } from '../state/submission-store';
import { border, fonts, radius, typography } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { detectPlatform, platformLabel } from '../utils/format';

type SubmitProblem = 'invalid' | 'temporary' | 'storage' | null;

type Stage =
  | { kind: 'editing' }
  | { kind: 'submitting' }
  | { kind: 'tracking' }
  | { kind: 'terminal' }
  | { kind: 'stopped'; notFound: boolean }
  | { kind: 'unconfirmed' };

/** Transparent-modal route: the sheet is the screen. A real capture is queued, then tracked by polling. */
export function ShareScreen() {
  const nav = useNavigation<RootNav>();
  const { params } = useRoute<RouteProp<RootParamList, 'Share'>>();
  const sharedUrl = params?.url;
  const { colors } = useTheme();
  const { s, loc } = useLang();
  const { session } = useAuth();
  // Only reload is used: the server is the source of truth, never a local fake row.
  const { reload } = useItems();
  const [open, setOpen] = useState(true);
  const [url, setUrl] = useState(sharedUrl ?? '');
  const [invalid, setInvalid] = useState(false);
  const [submitProblem, setSubmitProblem] = useState<SubmitProblem>(null);
  const [stage, setStage] = useState<Stage>({ kind: 'editing' });
  const [snapshot, setSnapshot] = useState<ItemDetailResponse | null>(null);

  // The run controller owns both the POST and the subsequent poll so close/unmount/account change cancels them.
  const runRef = useRef<AbortController | null>(null);
  // The server's item id survives a stopped run so "Check status" can resume the same item without a new POST.
  const itemIdRef = useRef<string | null>(null);
  // A close during the POST may still have committed a row even without a response.
  const submitAttempted = useRef(false);
  // Synchronous guard set before any await: two rapid taps must not create two rows.
  const inFlight = useRef(false);
  // Guards against the slide-out timer and a manual close both calling goBack().
  const closing = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  // Unmount and account change both invalidate any in-flight run and the pending slide-out.
  useEffect(() => {
    return () => {
      runRef.current?.abort();
      if (closeTimer.current !== null) clearTimeout(closeTimer.current);
    };
  }, [session?.user.id]);

  // A native modal dismissal can unmount without close(); still refresh when a POST may exist.
  useEffect(() => {
    return () => {
      if (submitAttempted.current && !closing.current) void reloadRef.current();
    };
  }, []);

  // A new system share replaces any current draft and starts from editing.
  useEffect(() => {
    if (sharedUrl === undefined) return;
    runRef.current?.abort();
    itemIdRef.current = null;
    setUrl(sharedUrl);
    setStage({ kind: 'editing' });
    setSubmitProblem(null);
    setInvalid(false);
    setSnapshot(null);
  }, [sharedUrl]);

  // Re-opening the sheet after an ambiguous save restores the same draft and id.
  useEffect(() => {
    const userId = session?.user.id;
    if (!userId) return;
    let active = true;
    void secureSubmissionStore
      .read(userId)
      .then((pending) => {
        if (!active || pending === null) return;
        setUrl((current) => (current.length === 0 ? pending.url : current));
      })
      .catch((error: unknown) => {
        console.warn(
          '[share-screen] pending submission read failed:',
          error instanceof Error ? error.name : 'unknown',
        );
      });
    return () => {
      active = false;
    };
  }, [session?.user.id]);

  const platform = detectPlatform(url.trim());

  const onChangeUrl = (next: string) => {
    setUrl(next);
    if (invalid) setInvalid(false);
    if (submitProblem !== null) setSubmitProblem(null);
  };

  // One tracking helper for the 202 path and the "Check status" button.
  const startTracking = async () => {
    const itemId = itemIdRef.current;
    if (!itemId) return;

    // A newer run supersedes the previous one.
    runRef.current?.abort();
    const controller = new AbortController();
    runRef.current = controller;
    setStage({ kind: 'tracking' });

    const result = await pollCapture(itemId, controller.signal, (snap) => {
      if (!controller.signal.aborted) setSnapshot(snap);
    });
    if (controller.signal.aborted) return;

    if (result.kind === 'terminal') {
      setSnapshot(result.snapshot);
      setStage({ kind: 'terminal' });
      void reload();
      return;
    }

    // Aborted runs make no state writes.
    if (result.reason === 'aborted') return;

    if (
      result.reason === 'request_failed' &&
      result.error instanceof ApiClientError &&
      result.error.code === 'NOT_FOUND'
    ) {
      // No automatic retry: the item is gone.
      setStage({ kind: 'stopped', notFound: true });
      return;
    }

    // Timeout or an unreadable result: keep the last snapshot and offer a manual same-item check.
    setStage({ kind: 'stopped', notFound: false });
  };

  const save = () => {
    // Synchronous guard before any await.
    if (inFlight.current) return;

    const parsed = captureRequestSchema.safeParse({ url });
    if (!parsed.success) {
      setInvalid(true);
      setSubmitProblem('invalid');
      setStage({ kind: 'editing' });
      return;
    }

    const userId = session?.user.id;
    if (!userId) return;

    inFlight.current = true;
    submitAttempted.current = true;
    runRef.current?.abort();
    const controller = new AbortController();
    runRef.current = controller;
    setInvalid(false);
    setSubmitProblem(null);
    setStage({ kind: 'submitting' });

    void (async () => {
      try {
        // No queued state is shown until the id is durable and the server acknowledges.
        const response = await submitCaptureWithIdentity({
          userId,
          url: parsed.data.url,
          store: secureSubmissionStore,
          submit: submitCapture,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        itemIdRef.current = response.itemId;
        setSnapshot(null);
        setStage({ kind: 'tracking' });
        void reload();
        await startTracking();
      } catch (error) {
        if (isSubmitAbort(error, controller.signal)) return;

        if (error instanceof SubmissionPersistenceError) {
          setStage({ kind: 'editing' });
          setInvalid(false);
          setSubmitProblem('storage');
          return;
        }

        const failure = classifySubmitFailure(error);
        if (failure === 'invalid') {
          setStage({ kind: 'editing' });
          setInvalid(true);
          setSubmitProblem('invalid');
          return;
        }

        if (failure === 'temporary') {
          // The Save button is the deliberate manual retry; never auto-resend.
          setStage({ kind: 'editing' });
          setInvalid(false);
          setSubmitProblem('temporary');
          return;
        }

        if (failure === 'auth') {
          // The session mechanism owns sign-out; do not act on the session here.
          return;
        }

        // Ambiguous outcome: never auto-resend or offer a blind retry from this sheet.
        setStage({ kind: 'unconfirmed' });
        void reload();
      } finally {
        inFlight.current = false;
      }
    })();
  };

  const checkStatus = () => {
    // Same itemId, no POST.
    void startTracking();
  };

  const viewDetails = () => {
    runRef.current?.abort();
    const itemId = itemIdRef.current;
    if (itemId) nav.replace('Detail', { id: itemId });
  };

  // Close = abort tracking, refresh once if a row may exist, slide out, then pop the route.
  const close = () => {
    if (closing.current) return;
    closing.current = true;
    runRef.current?.abort();
    if (
      closeShouldReload({
        itemId: itemIdRef.current,
        submitAttempted: submitAttempted.current,
      })
    ) {
      void reload();
    }
    setOpen(false);
    closeTimer.current = setTimeout(() => nav.goBack(), 250);
  };

  return (
    <View style={{ flex: 1 }}>
      <BottomSheet visible={open} onClose={close} title={s.shareTitle} fullHeight>
        <Txt type="body" color="textSecondary">
          {s.shareIntro}
        </Txt>
        <TextInput
          accessibilityLabel={s.urlLabel}
          value={url}
          onChangeText={onChangeUrl}
          placeholder="https://…"
          placeholderTextColor={colors.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          editable={stage.kind === 'editing'}
          maxFontSizeMultiplier={2}
          style={{
            minHeight: 48,
            paddingHorizontal: 12,
            fontFamily: fonts.sans,
            fontSize: typography.body.fontSize,
            color: colors.text,
            backgroundColor: colors.background,
            borderWidth: border.width,
            borderColor: invalid ? colors.dangerText : colors.ink,
            borderRadius: radius.input,
          }}
        />
        {platform && <Tag>{s.detected(platformLabel[platform])}</Tag>}
        {stage.kind === 'editing' && submitProblem === 'invalid' && (
          <Txt type="body" color="dangerText">
            {s.invalidUrl}
          </Txt>
        )}
        {stage.kind === 'editing' && submitProblem === 'temporary' && (
          <Txt type="body" color="dangerText">
            {s.serverError}
          </Txt>
        )}
        {stage.kind === 'editing' && submitProblem === 'storage' && (
          <Txt type="body" color="dangerText">
            {s.shareStorageError}
          </Txt>
        )}
        <Button label={s.save} disabled={stage.kind !== 'editing'} onPress={save} />
        {/* Live region: assistive tech hears each status change. */}
        <View accessibilityLiveRegion="polite" style={{ gap: 4 }}>
          {stage.kind === 'submitting' && (
            <Txt type="body" color="textSecondary">
              {s.submitting}
            </Txt>
          )}
          {stage.kind === 'tracking' && (
            <>
              <Txt type="caption" color="textSecondary">
                {s.progress}
              </Txt>
              <StatusPill status={snapshot?.item.status ?? 'queued'} />
            </>
          )}
          {stage.kind === 'terminal' && snapshot && (() => {
            const failure = failureFor(snapshot.item);
            const notice = terminalNotice(snapshot.item);
            return (
              <>
                <StatusPill status={snapshot.item.status} />
                {notice.saved && (
                  <Txt type="body" color="successText">
                    {s.savedNotice}
                  </Txt>
                )}
                {notice.speechSkipped && (
                  <Txt type="body" color="textSecondary">
                    {s.speechNotProcessed}
                  </Txt>
                )}
                {notice.failed && failure && (
                  <View
                    accessible
                    style={{
                      gap: 4,
                      padding: 12,
                      backgroundColor: colors.surface,
                      borderWidth: border.width,
                      borderColor: colors.dangerText,
                      borderRadius: radius.card,
                    }}
                  >
                    {/* Icon beside the text, never inside it (native <Text> cannot host SVG). */}
                    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
                      <Icon name="alert" size={18} color="dangerText" />
                      <Txt type="body" bold color="dangerText" style={{ flex: 1 }}>
                        {loc(failure.reason)}
                      </Txt>
                    </View>
                    <Txt type="body">
                      {s.nextStep}
                      {loc(failure.next)}
                    </Txt>
                  </View>
                )}
                <Button label={s.viewDetails} onPress={viewDetails} />
                <Button label={s.close} variant="secondary" onPress={close} />
              </>
            );
          })()}
          {stage.kind === 'stopped' && stage.notFound && (
            <>
              <Txt type="heading" accessibilityRole="header">
                {s.notFoundTitle}
              </Txt>
              <Txt type="body" color="textSecondary">
                {s.notFoundHint}
              </Txt>
              <Button label={s.close} variant="secondary" onPress={close} />
            </>
          )}
          {stage.kind === 'stopped' && !stage.notFound && (
            <>
              {snapshot && <StatusPill status={snapshot.item.status} />}
              <Txt type="body" color="textSecondary">
                {s.statusUnknown}
              </Txt>
              <Button label={s.checkStatus} onPress={checkStatus} />
              <Button label={s.close} variant="secondary" onPress={close} />
            </>
          )}
          {stage.kind === 'unconfirmed' && (
            <>
              <Txt type="body" color="dangerText">
                {s.saveUnconfirmed}
              </Txt>
              <Button label={s.close} variant="secondary" onPress={close} />
            </>
          )}
        </View>
      </BottomSheet>
    </View>
  );
}
