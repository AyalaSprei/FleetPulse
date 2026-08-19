import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  output,
  untracked,
  ViewEncapsulation,
  viewChild,
} from '@angular/core';
import * as L from 'leaflet';
import { TruckView } from '../../models/truck.model';

/** Tel Aviv — the simulator keeps the fleet circling this point (server.js). */
const CITY_CENTER: L.LatLngExpression = [32.0853, 34.7818];
const DEFAULT_ZOOM = 14;

/**
 * Leaflet map showing exactly one marker per truck at its latest known position.
 *
 * No positional history is drawn: a GPS batch of 30 readings is collapsed to its
 * newest fix upstream in the pipeline, so it moves this marker at most once.
 *
 * Encapsulation is disabled because Leaflet builds marker DOM outside Angular's
 * template, so scoped styles would never reach it. Class names are `fp-` prefixed
 * to keep the global surface small.
 */
@Component({
  selector: 'app-fleet-map',
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  template: `<div class="fp-map" #host></div>`,
  styleUrl: './fleet-map.component.css',
})
export class FleetMapComponent {
  readonly trucks = input.required<TruckView[]>();
  readonly selectedTruckId = input<string | null>(null);
  readonly truckSelected = output<string>();

  private readonly host = viewChild.required<ElementRef<HTMLDivElement>>('host');

  private map: L.Map | null = null;
  private readonly markers = new Map<string, L.Marker>();
  private resizeObserver: ResizeObserver | null = null;
  private hasFitBounds = false;

  constructor() {
    afterNextRender(() => this.initMap());

    effect(() => {
      const trucks = this.trucks();
      const selected = this.selectedTruckId();
      this.render(trucks, selected);
    });

    inject(DestroyRef).onDestroy(() => this.destroyMap());
  }

  private initMap(): void {
    const element = this.host().nativeElement;

    this.map = L.map(element, {
      center: CITY_CENTER,
      zoom: DEFAULT_ZOOM,
      zoomControl: true,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(this.map);

    // Keep the map sized correctly when the dashboard layout reflows.
    this.resizeObserver = new ResizeObserver(() => this.map?.invalidateSize());
    this.resizeObserver.observe(element);

    // The effect above may have run before the map existed — draw what we have.
    untracked(() => this.render(this.trucks(), this.selectedTruckId()));
  }

  private render(trucks: TruckView[], selectedId: string | null): void {
    const map = this.map;
    if (!map) return;

    const seen = new Set<string>();

    for (const truck of trucks) {
      if (!Number.isFinite(truck.location.lat) || !Number.isFinite(truck.location.lng)) continue;
      seen.add(truck.id);
      this.renderTruck(map, truck, truck.id === selectedId);
    }

    for (const [id, marker] of this.markers) {
      if (seen.has(id)) continue;
      marker.remove();
      this.markers.delete(id);
    }

    this.fitOnce(map, trucks);
  }

  private renderTruck(map: L.Map, truck: TruckView, isSelected: boolean): void {
    const position = L.latLng(truck.location.lat, truck.location.lng);
    const existing = this.markers.get(truck.id);

    if (existing) {
      existing.setLatLng(position);
      existing.setIcon(this.buildIcon(truck, isSelected));
      existing.setZIndexOffset(isSelected ? 1000 : 0);
      existing.setTooltipContent(this.buildTooltip(truck));
      return;
    }

    const marker = L.marker(position, {
      icon: this.buildIcon(truck, isSelected),
      keyboard: true,
      title: truck.name,
      zIndexOffset: isSelected ? 1000 : 0,
    })
      .addTo(map)
      .bindTooltip(this.buildTooltip(truck), { direction: 'top', offset: [0, -16] })
      .on('click', () => this.truckSelected.emit(truck.id));

    this.markers.set(truck.id, marker);
  }

  private buildIcon(truck: TruckView, isSelected: boolean): L.DivIcon {
    const classes = [
      'fp-pin',
      `fp-pin--${truck.status}`,
      isSelected ? 'fp-pin--selected' : '',
      truck.stale ? 'fp-pin--stale' : '',
      truck.lowFuel ? 'fp-pin--alert' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const heading = Number.isFinite(truck.heading) ? truck.heading : 0;
    const faulted = truck.speedFault !== null || truck.fuelFault !== null;

    return L.divIcon({
      className: 'fp-pin-wrapper',
      iconSize: [28, 28],
      iconAnchor: [14, 14],
      html: `
        <div class="${classes}">
          <span class="fp-pin__dot" style="transform: rotate(${heading}deg)"></span>
          ${faulted ? '<span class="fp-pin__warn" aria-hidden="true">!</span>' : ''}
          <span class="fp-pin__label">${this.escape(this.shortName(truck.name))}</span>
        </div>`,
    });
  }

  private buildTooltip(truck: TruckView): string {
    const speed =
      truck.speedFault !== null
        ? 'speed sensor fault'
        : truck.speed !== null
          ? `${truck.speed.toFixed(0)} km/h`
          : 'no reading';
    const fuel =
      truck.fuel !== null ? `${truck.fuel.toFixed(0)}% fuel` : 'fuel unknown';

    return `<strong>${this.escape(truck.name)}</strong><br>${truck.status} · ${speed} · ${fuel}`;
  }

  /** Frames the whole fleet the first time real positions are available. */
  private fitOnce(map: L.Map, trucks: TruckView[]): void {
    if (this.hasFitBounds) return;

    const points = trucks
      .filter((truck) => truck.hasTelemetry || truck.location.lat !== 0)
      .map((truck) => L.latLng(truck.location.lat, truck.location.lng));

    if (points.length < 2) return;

    map.fitBounds(L.latLngBounds(points).pad(0.2));
    this.hasFitBounds = true;
  }

  private shortName(name: string): string {
    return name.replace(/^Truck\s+/i, '');
  }

  private escape(value: string): string {
    return value.replace(
      /[&<>"']/g,
      (char) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
    );
  }

  private destroyMap(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.markers.clear();
    this.map?.remove();
    this.map = null;
  }
}
