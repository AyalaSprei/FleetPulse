import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { Scale, gaugeTrack, gaugeValueArc } from '../../services/sparkline';

const CENTRE = 50;
const RADIUS = 38;

/**
 * A 270° dial for one live metric.
 *
 * `value` is `null` until a trusted reading exists, and the dial renders empty
 * rather than falling back to zero — an unknown speed is not a stationary
 * truck. When the sensor is faulty the dial shows the last trusted value and is
 * visibly marked, matching how the truck list already presents it.
 */
@Component({
  selector: 'app-gauge',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './gauge.component.css',
  template: `
    <svg viewBox="0 0 100 100" class="gauge" role="img" [attr.aria-label]="ariaLabel()">
      <path class="gauge__track" [attr.d]="track" />
      @if (valueArc(); as arc) {
        <path class="gauge__value" [attr.d]="arc" />
      }
    </svg>

    <div class="gauge__readout">
      <span class="gauge__number" [class.gauge__number--empty]="value() === null">
        {{ display() }}
      </span>
      <span class="gauge__unit">{{ unit() }}</span>
    </div>

    <span class="gauge__label">{{ label() }}</span>

    @if (held()) {
      <span class="gauge__held" [title]="heldTitle()">held</span>
    }
  `,
})
export class GaugeComponent {
  readonly value = input.required<number | null>();
  readonly scale = input.required<Scale>();
  readonly label = input('');
  readonly unit = input('');
  readonly digits = input(0);
  /** ok | warn | danger — drives the arc colour. */
  readonly tone = input<'ok' | 'warn' | 'danger'>('ok');
  /** The sensor is faulty and this is the last trusted value carried forward. */
  readonly held = input(false);
  readonly heldTitle = input('');

  readonly track = gaugeTrack(CENTRE, CENTRE, RADIUS);

  readonly valueArc = computed(() =>
    gaugeValueArc(CENTRE, CENTRE, RADIUS, this.value(), this.scale()),
  );

  readonly display = computed(() => {
    const value = this.value();
    return value === null ? '—' : value.toFixed(this.digits());
  });

  readonly ariaLabel = computed(() => {
    const value = this.value();
    if (value === null) return `${this.label()}: no trusted reading`;
    const suffix = this.held() ? ' (sensor fault, last trusted value)' : '';
    return `${this.label()}: ${value.toFixed(this.digits())} ${this.unit()}${suffix}`;
  });
}
