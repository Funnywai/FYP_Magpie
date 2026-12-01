import type { ExtractedField } from '@magpie/shared';
import { View } from 'react-native';

import { border, radius } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { useLang } from '../i18n/LangProvider';
import { isLowConfidence } from '../utils/format';
import { ConfidenceBadge } from './ConfidenceBadge';
import { Icon } from './Icon';
import { Tag } from './Tag';
import { Txt } from './Txt';

type Props = { field: ExtractedField };

export function FieldRow({ field }: Props) {
  const { colors } = useTheme();
  const { s } = useLang();
  // The API stores 0-1; the badge speaks 0-100, but the review threshold stays raw.
  const percent = Math.round(field.confidence * 100);
  const low = isLowConfidence(field.confidence);
  const value = field.fieldValue ?? s.notFoundValue;
  const hasValue = field.fieldValue !== null;
  const evidence = `${s.evidenceSource[field.evidenceSource]} · ${field.evidenceRef}`;
  const flags = [field.userCorrected ? s.corrected : null, field.verified ? s.verified : null, low ? s.needsReview : null].filter(Boolean).join(', ');
  return (
    <View
      // One spoken sentence: name, value, confidence, evidence and flags.
      accessible
      accessibilityLabel={`${field.fieldName}: ${value}. ${s.confidence(percent)}. ${s.evidence}: ${evidence}${flags ? `. ${flags}` : ''}`}
      style={{
        minHeight: 48,
        padding: 12,
        gap: 4,
        backgroundColor: colors.surface,
        borderRadius: radius.card,
        borderWidth: border.width,
        borderColor: low ? colors.warningText : colors.ink,
      }}
    >
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <Txt type="caption" color="textSecondary">
          {field.fieldName}
        </Txt>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          {field.userCorrected && <Tag>{s.corrected}</Tag>}
          {field.verified && <Tag>{s.verified}</Tag>}
          {low && (
            // Sibling layout: SVG cannot be nested inside native <Text>.
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Icon name="alert" size={14} color="warningText" />
              <Txt type="caption" bold color="warningText">
                {s.needsReview}
              </Txt>
            </View>
          )}
          <ConfidenceBadge value={percent} />
        </View>
      </View>
      <Txt type="body" bold color={hasValue ? 'text' : 'textSecondary'}>
        {value}
      </Txt>
      {/* Evidence is monospace so timestamps line up and read as citations. */}
      <Txt type="caption" mono color="textSecondary">
        {evidence}
      </Txt>
    </View>
  );
}
