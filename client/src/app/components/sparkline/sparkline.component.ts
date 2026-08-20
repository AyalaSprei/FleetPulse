import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { Scale, SeriesPoint, buildSeries } from '../../services/sparkline';

/**
 * A single metric over time. Presentational — all geometry comes from the pure
 * functions in `sparkline.ts`.
 *
 * Two stroke styles, and the distinction is the point of the component: solid
 * is a measured value, dashed is one that was held through a sensor fault or
 * backfilled from the server's synthetic history. Drawing them identically
 * would let generated data pass as measurement.
 */
@Component({
  selector: 'app-sparkline',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './sparkline.component.css',
  template: `
    <svg
      class="spark"
      [attr.viewBox]="'0 0 ' + width() + ' ' + height()"
      preserveAspectRatio="none"
      role="img"
      [attr.aria-label]="ariaLabel()"
    >
      @for (path of geometry().area; track $index) {
        <path class="spark__area" [attr.d]="path" />
      }
      @for (path of geometry().provisional; track $index) {
        <path class="spark__line spark__line--held" [attr.d]="path" />
      }
      @for (path of geometry().solid; track $index) {
        <path class="spark__line" [attr.d]="path" />
      }
      @if (geometry().last; as last) {
        <circle class="spark__head" [attr.cx]="last.x" [attr.cy]="last.y" r="2.2" />
      }
    </svg>
  `,
})
export class SparklineComponent {
  readonly points = input.required<readonly SeriesPoint[]>();
  readonly scale = input.required<Scale>();
  readonly width = input(260);
  readonly height = input(48);
  /** Fixed time window, so the x axis does not rescale on every new sample. */
  readonly domain = input<{ from: number; to: number } | undefined>(undefined);
  readonly label = input('');
  readonly unit = input('');

  readonly geometry = computed(() =>
    buildSeries(this.points(), {
      width: this.width(),
      height: this.height(),
      scale: this.scale(),
      padding: 3,
      domain: this.domain(),
    }),
  );

  readonly ariaLabel = computed(() => {
    const last = this.geometry().last;
    const value = last === null ? 'no data' : `${last.value.toFixed(0)}${this.unit()}`;
    return `${this.label()} over time, currently ${value}`;
  });
}
