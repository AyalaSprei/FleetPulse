import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { AlertService } from '../../services/alert.service';
import {
  ALERT_SEVERITIES,
  AlertSeverity,
  MAX_ALERT_MESSAGE_LENGTH,
  TruckAlert,
} from '../../models/alert.model';

/**
 * Sends an alert to one truck and lists what this tab has seen for it.
 *
 * There is no acknowledgement control. `acknowledged` is hard-coded `false` by
 * the server and no endpoint can ever change it, so a tick box here would be
 * pure decoration.
 */
@Component({
  selector: 'app-alert-panel',
  // Plain event bindings rather than FormsModule: two controls do not justify
  // pulling @angular/forms into a bundle that otherwise has no forms in it, and
  // the route-manager form is built the same way.
  imports: [DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './alert-panel.component.html',
  styleUrl: './alert-panel.component.css',
})
export class AlertPanelComponent {
  private readonly alerts = inject(AlertService);

  readonly truckId = input.required<string>();
  readonly truckName = input.required<string>();

  readonly severities = ALERT_SEVERITIES;
  readonly maxLength = MAX_ALERT_MESSAGE_LENGTH;

  readonly message = signal('');
  readonly severity = signal<AlertSeverity>('info');

  readonly error = this.alerts.error;
  readonly log = computed(() => this.alerts.alertsFor(this.truckId()));
  readonly sending = computed(() => this.alerts.isSending(this.truckId()));
  readonly canSend = computed(() => this.message().trim().length > 0 && !this.sending());
  readonly remaining = computed(() => this.maxLength - this.message().length);

  setMessage(event: Event): void {
    this.message.set((event.target as HTMLInputElement).value);
  }

  setSeverity(event: Event): void {
    this.severity.set((event.target as HTMLSelectElement).value as AlertSeverity);
  }

  send(event: Event): void {
    event.preventDefault();
    if (!this.canSend()) return;

    this.alerts.send({
      truckId: this.truckId(),
      message: this.message(),
      severity: this.severity(),
    });

    this.message.set('');
  }

  who(alert: TruckAlert): string {
    return this.alerts.who(alert);
  }

  isMine(alert: TruckAlert): boolean {
    return this.alerts.isMine(alert);
  }

  dismissError(): void {
    this.alerts.dismissError();
  }
}
