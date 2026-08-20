import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { DispatcherPresenceService } from '../../services/dispatcher-presence.service';
import { TruckView } from '../../models/truck.model';

/**
 * Who else is on the board, and what they are looking at.
 *
 * The count comes from the server (`activeDispatchers`) while the names come from
 * events we happened to witness, so the two can disagree — the gap is shown
 * rather than hidden, because the server never replays the existing roster.
 */
@Component({
  selector: 'app-presence-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './presence-bar.component.html',
  styleUrl: './presence-bar.component.css',
})
export class PresenceBarComponent {
  private readonly presence = inject(DispatcherPresenceService);

  readonly trucks = input.required<TruckView[]>();

  readonly others = this.presence.others;
  readonly unidentified = this.presence.unidentifiedCount;
  readonly connection = this.presence.connection;
  /** Our short id, so our own avatar matches the one peers see for us. */
  readonly myLabel = this.presence.myName;

  /** Beacon-derived: everyone who has proven they are here, plus us. */
  readonly totalActive = this.presence.activeCount;

  readonly myViewingName = computed(() => this.truckName(this.presence.myViewing()));

  truckName(truckId: string | null): string | null {
    if (!truckId) return null;
    return this.trucks().find((truck) => truck.id === truckId)?.name ?? truckId;
  }

  /** Two-letter monogram for the avatar chip. */
  initials(label: string): string {
    return label.slice(0, 2).toUpperCase();
  }
}
