import { useFocusEffect, useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Image, Linking, Pressable, ScrollView, View } from 'react-native';

import { uuidSchema, type ItemDetailResponse } from '@magpie/shared';

import { BottomSheet } from '../components/BottomSheet';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { ErrorBanner } from '../components/ErrorBanner';
import { FieldRow } from '../components/FieldRow';
import { HardShadow } from '../components/HardShadow';
import { Icon } from '../components/Icon';
import { Screen } from '../components/Screen';
import { Skeleton } from '../components/Skeleton';
import { StatusPill } from '../components/StatusPill';
import { Tag } from '../components/Tag';
import { Thumb } from '../components/Thumb';
import { Txt } from '../components/Txt';
import { useLang } from '../i18n/LangProvider';
import { ApiClientError, deleteItem, getItemDetail, getItemThumbnailUrl } from '../lib/api';
import type { RootNav, RootParamList } from '../navigation/types';
import { useCapturedItem } from '../state/CaptureTrackerProvider';
import { isTerminalStatus } from '../state/capture-poll';
import { catchUpDecision, detailFailureOutcome, detailReadSource, showRefreshStatus } from '../state/detail-view';
import { displayTitle, failureFor, toUiItem } from '../state/item-mapper';
import { useItems } from '../state/ItemsProvider';
import { border, radius } from '../theme/tokens';
import { useLayout } from '../theme/useLayout';
import { useTheme } from '../theme/useTheme';
import { formatDate, formatTimestamp, platformLabel } from '../utils/format';

type DetailState =
  | { kind: 'loading' }
  | { kind: 'loaded'; detail: ItemDetailResponse; stale: boolean }
  | { kind: 'notFound' }
  | { kind: 'error' };

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ gap: 8 }}>
      <Txt type="heading" accessibilityRole="header">
        {title}
      </Txt>
      {children}
    </View>
  );
}

export function DetailScreen() {
  const nav = useNavigation<RootNav>();
  const { id } = useRoute<RouteProp<RootParamList, 'Detail'>>().params;
  const { colors } = useTheme();
  const { s, loc, lang } = useLang();
  const { items, reload, removeItem } = useItems();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState(false);
  // Stack screen: all four safe-area insets apply.
  const L = useLayout(false);
  // An invalid route id is a not-found, and must never reach the network.
  const validId = uuidSchema.safeParse(id).success;
  const [state, setState] = useState<DetailState>({ kind: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [thumbnail, setThumbnail] = useState<{ itemId: string; url: string } | null>(null);
  // Transcript starts expanded so the evidence is visible without an extra tap.
  const [openTranscript, setOpenTranscript] = useState(true);
  // Aborting this controller cancels the focused read or a superseded retry.
  const controllerRef = useRef<AbortController | null>(null);
  // Last successfully loaded detail, kept so a failed refresh can stay on screen.
  const snapshotRef = useRef<ItemDetailResponse | null>(null);
  // Guards the Home catch-up effect against reloading for the same status twice.
  const catchUpRef = useRef<string | null>(null);
  // Keeps one catch-up read in flight without marking the transition as done early.
  const catchUpPending = useRef<string | null>(null);
  // A newer refresh owns the button state, so an older one cannot re-enable it.
  const refreshId = useRef(0);
  // Tracked items are kept current by the global tracker; untracked ones read on focus.
  const captured = useCapturedItem(id);
  const readSource = detailReadSource({
    tracked: captured.tracked,
    pending: captured.pending,
    error: captured.error,
  });

  const fetchDetail = useCallback(
    async (showLoading: boolean) => {
      if (!validId) return;
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      if (showLoading) setState({ kind: 'loading' });

      try {
        const detail = await getItemDetail(id, controller.signal);
        if (controller.signal.aborted || controllerRef.current !== controller) return;
        if (detail.item.id !== id) {
          snapshotRef.current = null;
          setState({ kind: 'error' });
          return;
        }
        snapshotRef.current = detail;
        setState({ kind: 'loaded', detail, stale: false });
      } catch (error) {
        if (controller.signal.aborted || controllerRef.current !== controller) return;
        const snapshot = snapshotRef.current;
        const outcome = detailFailureOutcome({
          error,
          routeId: id,
          snapshotId: snapshot?.item.id ?? null,
        });
        if (outcome === 'notFound') {
          snapshotRef.current = null;
          setState({ kind: 'notFound' });
          return;
        }
        if (outcome === 'stale' && snapshot) {
          setState({ kind: 'loaded', detail: snapshot, stale: true });
          return;
        }
        setState({ kind: 'error' });
      }
    },
    [id, validId],
  );

  const loadedItem = state.kind === 'loaded' ? state.detail.item : null;
  const loadedItemId = loadedItem?.id ?? null;
  const loadedOwnerId = loadedItem?.userId ?? null;
  const loadedStatus = loadedItem?.status ?? null;

  useEffect(() => {
    if (loadedItemId === null || loadedOwnerId === null) return;
    const controller = new AbortController();
    let active = true;
    void getItemThumbnailUrl(loadedItemId, loadedOwnerId, controller.signal)
      .then((url) => {
        if (!active) return;
        setThumbnail(url === null ? null : { itemId: loadedItemId, url });
      })
      .catch(() => {
        if (active) {
          setThumbnail((current) => (current?.itemId === loadedItemId ? current : null));
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [loadedItemId, loadedOwnerId, loadedStatus]);

  const thumbnailUrl = thumbnail?.itemId === id ? thumbnail.url : null;

  // Fetch on focus; a blur or an id change aborts the read. No polling loop here.
  useFocusEffect(
    useCallback(() => {
      if (!validId || readSource === 'tracker') return;
      const hadSnapshot = snapshotRef.current?.item.id === id;
      // A tracked item reaching terminal or a tracker error returns to the
      // existing one-time read without a loading flash.
      void fetchDetail(captured.tracked ? false : !hadSnapshot);
      return () => {
        controllerRef.current?.abort();
      };
      // `captured.pending` is intentional: a true→false transition must abort
      // an in-flight error fallback before an older detail can overwrite the
      // tracker's terminal snapshot.
    }, [id, validId, readSource, captured.tracked, captured.pending, fetchDetail]),
  );

  // Tracked snapshots arrive outside the focus fetch, so apply them as they land.
  useEffect(() => {
    if (captured.removed) {
      snapshotRef.current = null;
      setState({ kind: 'notFound' });
      return;
    }
    if (!captured.snapshot || captured.snapshot.item.id !== id) return;
    snapshotRef.current = captured.snapshot;
    setState({ kind: 'loaded', detail: captured.snapshot, stale: false });
  }, [captured.removed, captured.snapshot, id]);

  // When the server has reached a terminal state, refresh the Home list once.
  const loadedDetail = state.kind === 'loaded' && state.detail.item.id === id ? state.detail : null;
  const homeRow = items.find((it) => it.id === id);
  useEffect(() => {
    if (!loadedDetail || !homeRow) return;
    const status = loadedDetail.item.status;
    const decision = catchUpDecision({
      id,
      detailStatus: status,
      homeStatus: homeRow.status,
      lastKey: catchUpRef.current,
      detailTerminal: isTerminalStatus(status),
    });
    if (!decision.should || catchUpPending.current === decision.key) return;

    catchUpPending.current = decision.key;
    let cancelled = false;
    void reload().then((ok) => {
      if (catchUpPending.current === decision.key) catchUpPending.current = null;
      if (ok && !cancelled) catchUpRef.current = decision.key;
    });
    return () => {
      cancelled = true;
    };
  }, [loadedDetail, homeRow, reload, id]);

  // The refresh button re-reads only this item; it never posts or starts a poll.
  const refreshStatus = async () => {
    const id = refreshId.current + 1;
    refreshId.current = id;
    setRefreshing(true);
    try {
      await fetchDetail(false);
    } finally {
      if (refreshId.current === id) setRefreshing(false);
    }
  };

  // Never show a snapshot that belongs to a different route id.
  const view: DetailState =
    !validId
      ? { kind: 'notFound' }
      : state.kind === 'loaded' && state.detail.item.id !== id
        ? { kind: 'loading' }
        : state;

  const doDelete = async () => {
    setDeleting(true);
    setDeleteError(false);
    try {
      await deleteItem(id);
    } catch (error) {
      // A 404 means it is already gone, which is the outcome the user asked for.
      if (!(error instanceof ApiClientError && error.code === 'NOT_FOUND')) {
        setDeleting(false);
        setDeleteError(true);
        return;
      }
    }
    setDeleting(false);
    setConfirmDelete(false);
    removeItem(id);
    nav.goBack();
  };

  // 48px bordered back control; the OS gesture / hardware back also works.
  const back = (
    <Pressable accessibilityRole="button" accessibilityLabel={s.back} onPress={() => nav.goBack()} style={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface, borderWidth: border.width, borderColor: colors.ink, borderRadius: radius.button }}>
      <Icon name="back" />
    </Pressable>
  );

  const body = (): ReactNode => {
    if (view.kind === 'loading') {
      return (
        <View accessible accessibilityLabel={s.loading} style={{ gap: 8 }}>
          <Skeleton height={20} />
          <Skeleton height={20} width="70%" />
          <Skeleton height={72} />
        </View>
      );
    }
    if (view.kind === 'notFound') {
      return <EmptyState title={s.notFoundTitle} hint={s.notFoundHint} actionLabel={s.back} onAction={() => nav.goBack()} />;
    }
    if (view.kind === 'error') {
      return <ErrorBanner message={s.loadError} onRetry={() => void fetchDetail(true)} />;
    }

    const { detail, stale } = view;
    const item = detail.item;
    const pending = item.status === 'queued' || item.status === 'processing';
    const failure = failureFor(item);
    const savedDate = formatDate(item.createdAt, lang);
    const updatedDate = formatDate(item.updatedAt, lang);
    const caption = item.caption?.trim() ? item.caption : null;

    return (
      <>
        <HardShadow grow={false}>
          {thumbnailUrl ? (
            <View
              style={{
                borderWidth: border.width,
                borderColor: colors.ink,
                borderRadius: radius.tag,
                overflow: 'hidden',
                aspectRatio: 16 / 9,
              }}
            >
              <Image
                source={{ uri: thumbnailUrl }}
                style={{ width: '100%', height: '100%' }}
                resizeMode="cover"
                accessibilityLabel={s.thumbnail}
                accessibilityIgnoresInvertColors
                onError={() => {
                  setThumbnail((current) => (current?.itemId === item.id ? null : current));
                }}
              />
            </View>
          ) : (
            <Thumb item={toUiItem(item)} ratio={16 / 9} />
          )}
        </HardShadow>
        {/* Opening the original post is the one outward link, and it only calls the OS. */}
        <Button label={s.openOriginal} variant="ghost" accessibilityHint={s.openOriginalHint} onPress={() => void Linking.openURL(item.sourceUrl).catch(() => undefined)} style={{ alignSelf: 'flex-start' }} />
        <Txt type="title" accessibilityRole="header">
          {displayTitle(item)}
        </Txt>
        <Txt type="caption" color="textSecondary">
          {`${s.platformName}: ${platformLabel[item.sourcePlatform]} · ${s.contentLabel[item.contentType]}`}
        </Txt>
        <Txt type="caption" color="textSecondary">
          {`${s.savedAt(savedDate)} · ${s.updatedAt(updatedDate)}`}
        </Txt>
        <StatusPill status={item.status} />
        {stale && (
          <Txt type="body" color="textSecondary">
            {s.detailStale}
          </Txt>
        )}
        {failure && (
          <View accessible style={{ gap: 4, padding: 12, backgroundColor: colors.surface, borderWidth: border.width, borderColor: colors.dangerText, borderRadius: radius.card }}>
            {/* Icon beside the text, never inside it (native <Text> cannot host SVG). */}
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
              <Icon name="alert" size={18} color="dangerText" />
              <Txt type="body" bold color="dangerText" style={{ flex: 1 }}>
                {loc(failure.reason)}
              </Txt>
            </View>
            <Txt type="body">{s.nextStep}{loc(failure.next)}</Txt>
          </View>
        )}
        {pending && (
          <View style={{ gap: 8 }}>
            <Txt type="body" color="textSecondary">
              {s.processingA11y}
            </Txt>
            {showRefreshStatus({ tracked: captured.tracked, error: captured.error }) && (
              <Button label={s.refreshStatus} variant="secondary" disabled={refreshing} onPress={() => void refreshStatus()} style={{ alignSelf: 'flex-start' }} />
            )}
          </View>
        )}
        {caption !== null && (
          <Section title={s.caption}>
            <Txt type="body">{caption}</Txt>
          </Section>
        )}
        {detail.fields.length > 0 && (
          <Section title={s.fields}>
            {detail.fields.map((f) => (
              <FieldRow key={f.id} field={f} />
            ))}
          </Section>
        )}
        {detail.transcript.length > 0 && (
          // Collapsible; the expanded state is announced to screen readers.
          <Section title={s.transcript}>
            <Pressable accessibilityRole="button" accessibilityLabel={`${openTranscript ? s.collapse : s.expand} ${s.transcript}`} accessibilityState={{ expanded: openTranscript }} onPress={() => setOpenTranscript((o) => !o)} style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Icon name={openTranscript ? 'chevronDown' : 'chevronRight'} size={20} />
              <Txt type="body" bold>
                {openTranscript ? s.collapse : s.expand} ({s.segments(detail.transcript.length)})
              </Txt>
            </Pressable>
            {openTranscript &&
              detail.transcript.map((seg) => (
                <View key={seg.id} accessible accessibilityLabel={`${formatTimestamp(seg.startSeconds)}, ${s.langTag[seg.language]}: ${seg.text}`} style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: 8 }}>
                  <Txt type="caption" mono color="textSecondary">
                    {formatTimestamp(seg.startSeconds)}
                  </Txt>
                  <Tag>{s.langTag[seg.language]}</Tag>
                  <Txt type="body" style={{ flexBasis: 160, flexGrow: 1, flexShrink: 1 }}>
                    {seg.text}
                  </Txt>
                </View>
              ))}
          </Section>
        )}
        {item.transcriptStatus === 'skipped' && (
          <Txt type="body" color="textSecondary">
            {s.speechNotProcessed}
          </Txt>
        )}
        {item.status === 'done' && detail.fields.length === 0 && detail.transcript.length === 0 && (
          <Txt type="body" color="textSecondary">
            {s.noDetailsYet}
          </Txt>
        )}
      </>
    );
  };

  // Fixed layout: back row then scrolling body; no pinned action bar.
  return (
    <Screen>
      <View style={{ paddingLeft: L.padLeft, paddingRight: L.padRight, paddingVertical: 8, flexDirection: 'row', justifyContent: 'space-between' }}>
        {back}
        {view.kind === 'loaded' && (
          <Pressable accessibilityRole="button" accessibilityLabel={s.deleteItem} onPress={() => { setDeleteError(false); setConfirmDelete(true); }} style={{ width: 48, height: 48, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface, borderWidth: border.width, borderColor: colors.ink, borderRadius: radius.button }}>
            <Icon name="trash" color="dangerText" />
          </Pressable>
        )}
      </View>
      <BottomSheet visible={confirmDelete} onClose={() => !deleting && setConfirmDelete(false)} title={s.deleteConfirmTitle}>
        <View style={{ gap: 12 }}>
          <Txt type="body">{s.deleteConfirmBody}</Txt>
          {deleteError && <Txt type="body" bold color="dangerText">{s.deleteFailed}</Txt>}
          <Button label={s.deleteItem} disabled={deleting} onPress={() => void doDelete()} />
          <Button label={s.cancel} variant="secondary" disabled={deleting} onPress={() => setConfirmDelete(false)} />
        </View>
      </BottomSheet>
      {/* Content is centred and capped at 720px on tablets. */}
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingLeft: L.padLeft, paddingRight: L.padRight, paddingBottom: 24, gap: 16, width: '100%', maxWidth: 720 + L.gutter * 2, alignSelf: 'center' }}>
        {body()}
      </ScrollView>
    </Screen>
  );
}
