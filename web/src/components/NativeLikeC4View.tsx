import { useMemo } from 'react';
import { LikeC4Model } from 'likec4/core/model';
import { LikeC4ModelProvider, ReactLikeC4 } from 'likec4/react';
import type { RawLikeC4Model } from '../lib/likec4';

interface NativeLikeC4ViewProps {
  rawModel: RawLikeC4Model;
  viewId: string;
  variant: 'diagram' | 'sequence';
  onNavigateView: (viewId: string) => void;
  onSelectItem?: (id: string | null) => void;
}

export default function NativeLikeC4View({
  rawModel,
  viewId,
  variant,
  onNavigateView,
  onSelectItem
}: NativeLikeC4ViewProps) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const likec4Model = useMemo(() => LikeC4Model.create(rawModel as any), [rawModel]);

  return (
    <LikeC4ModelProvider likec4model={likec4Model}>
      <ReactLikeC4
        viewId={viewId}
        colorScheme="dark"
        dynamicViewVariant={variant === 'sequence' ? 'sequence' : 'diagram'}
        pannable
        zoomable
        controls
        style={{ width: '100%', height: '100%' }}
        onNavigateTo={(to) => onNavigateView(String(to))}
        onNodeClick={(node) => {
          if (onSelectItem) onSelectItem(node.modelRef ?? node.id);
        }}
        onEdgeClick={(edge) => {
          if (onSelectItem) onSelectItem(edge.relations?.[0] ?? edge.id);
        }}
      />
    </LikeC4ModelProvider>
  );
}
