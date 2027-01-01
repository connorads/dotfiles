import type { Focus } from './focus';
import { formatShare, formatTokens } from './format';
import { Glyph } from './icons';
import { bucketInfo, type SegmentId } from './taxonomy';
import { tileName, tileText, type MapNode } from './treemap';
import { colour, covers, focusState } from './ui';

interface TreemapProps { root: MapNode; total: number; width: number; height: number; focus: Focus; folded: readonly SegmentId[] }

export function Treemap({ root, ...rest }: TreemapProps) {
  return <div className="cx-map" style={{ height: rest.height }}><MapPart node={root} {...rest} /></div>;
}
function MapPart({ node, ...props }: { node: MapNode } & Omit<TreemapProps, 'root'>) {
  // Both sides of every split use the same flex-basis, so growth alone sets the proportions.
  const style = { flexGrow: node.weight * 100 };
  if (node.kind === 'split') return <div className="cx-map-split" data-direction={node.direction} style={style}>{node.children.map((child, index) => <MapPart key={index} node={child} {...props} />)}</div>;
  const { total, width, height, focus, folded } = props;
  const { id, tokens } = node.tile;
  const name = tileName(id);
  const [share, count] = [formatShare(tokens / total), formatTokens(tokens)];
  const shows = tileText(name, share, count, { width: node.rect.width * width - 2, height: node.rect.height * height - 2 });
  const residual = id === 'unattributed';
  const contents = id === 'small' ? `: ${folded.map(part => bucketInfo[part].label).join(', ')}` : '';
  return <button type="button" className="cx-tile-hit" style={style} data-segment={id} aria-pressed={covers(focus.pinned, id, folded)} {...focusState(focus, id, folded)} {...focus.bind(id)}
    aria-label={`${name}, ${count} tokens, ${share}${contents}`} title={`${name} · ${count} (${share})${contents}`}>
    <span className="cx-tile" data-hatch={residual || undefined} data-large={shows?.large || undefined} style={{ backgroundColor: colour(id === 'small' ? 'other' : id, 'fill') }}>
      <span className="cx-tile-text" data-wrap={shows?.wrap || undefined}>{shows?.icon && <Glyph name={id} size={12} colour={residual || id === 'small' ? undefined : colour(id, 'icon')} />}<b>{name}</b></span>
      <span className="cx-tile-text"><em>{share}</em>{shows?.tokens && <small>{count}</small>}</span>
    </span>
  </button>;
}
