"""
Visual Explorer: a read-only view on top of the floor plans that shows rack
utilization, power draw, rack elevations and the cable topology. The page is
rendered by explorer.js, which loads all data for one floor plan from
ExplorerDataView in a single request.
"""
import json
import logging
import traceback
from collections import defaultdict

from dcim.models import CableTermination, Device, PowerPort, Rack
from django.contrib.auth.mixins import LoginRequiredMixin
from django.db.models import Sum
from django.db.models.functions import Coalesce
from django.http import Http404, HttpResponse, JsonResponse
from django.shortcuts import get_object_or_404, render
from django.urls import reverse
from django.utils.translation import gettext as _
from django.utils.translation import gettext_noop
from django.views import View

from .filtersets import FloorPlanFilterSet
from .models import FloorPlan, FloorPlanItem
from .preview import render_preview_svg

logger = logging.getLogger('netbox.plugins.netbox_floorplanner')

__all__ = ('ExplorerDataView', 'ExplorerPreviewView', 'ExplorerView', 'explorer_config')

EXPLORER_STRINGS = (
    gettext_noop('Floor plan'),
    gettext_noop('Racks'),
    gettext_noop('Cables'),
    gettext_noop('Search…'),
    gettext_noop('Loading…'),
    gettext_noop('Color by'),
    gettext_noop('RU utilization'),
    gettext_noop('Power draw'),
    gettext_noop('Status'),
    gettext_noop('Role'),
    gettext_noop('Airflow'),
    gettext_noop('Front'),
    gettext_noop('Rear'),
    gettext_noop('Both'),
    gettext_noop('Show cables'),
    gettext_noop('Rack details'),
    gettext_noop('Device details'),
    gettext_noop('Cable details'),
    gettext_noop('Connections'),
    gettext_noop('Connected racks'),
    gettext_noop('Connected to {name}'),
    gettext_noop('{n} racks'),
    gettext_noop('{n} cables'),
    gettext_noop('{n} cable'),
    gettext_noop('{n} devices'),
    gettext_noop('{n} ports'),
    gettext_noop('used'),
    gettext_noop('Position'),
    gettext_noop('Height'),
    gettext_noop('Type'),
    gettext_noop('Face'),
    gettext_noop('Length'),
    gettext_noop('Color'),
    gettext_noop('A side'),
    gettext_noop('B side'),
    gettext_noop('View in NetBox'),
    gettext_noop('Show in rack view'),
    gettext_noop('Show in cable topology'),
    gettext_noop('All cable types'),
    gettext_noop('All roles'),
    gettext_noop('Only selected racks'),
    gettext_noop('Fit to screen'),
    gettext_noop('Zoom in'),
    gettext_noop('Zoom out'),
    gettext_noop('Export SVG'),
    gettext_noop('Fullscreen'),
    gettext_noop('Select racks on the floor plan (Shift+click) or show all racks.'),
    gettext_noop('No racks on this floor plan.'),
    gettext_noop('No cables found.'),
    gettext_noop('Click a rack, device or cable for details.'),
    gettext_noop('Shift+click: select several racks · Wheel: zoom · Drag: pan'),
    gettext_noop('Clear selection'),
    gettext_noop('No data'),
    gettext_noop('External'),
    gettext_noop('Unknown'),
    gettext_noop('Average utilization'),
    gettext_noop('Total power'),
    gettext_noop('Not racked'),
    gettext_noop('Child device'),
    gettext_noop('Selected device'),
    gettext_noop('All (bundled)'),
    gettext_noop('None'),
    gettext_noop('Click a device to show its cables.'),
)


def explorer_strings():
    return {s: _(s) for s in EXPLORER_STRINGS}


def explorer_config(request, floorplan):
    return {
        'floorplan': floorplan.pk if floorplan else None,
        'tab': request.GET.get('tab', 'floorplan'),
        'search': request.GET.get('search', ''),
        'data_url': reverse('plugins:netbox_floorplanner:explorer_data'),
        'strings': explorer_strings(),
    }


def parent_device_id(device):
    """ID of the parent device for child devices; the reverse one-to-one raises if unset."""
    bay = getattr(device, 'parent_bay', None)
    return bay.device_id if bay else None


def num(value):
    return float(value) if value is not None else None


class ExplorerView(LoginRequiredMixin, View):
    """Floor plan overview, or the explorer for the floor plan given in the URL."""
    template_name = 'netbox_floorplanner/explorer.html'
    # The global tenant filter of NetBox-Utilities looks for this attribute and adds the
    # selected tenant (group) to the query parameters, as it does for NetBox's own lists.
    filterset = FloorPlanFilterSet

    def get(self, request):
        permitted = FloorPlan.objects.restrict(request.user, 'view')
        filterset = self.filterset(
            request.GET, permitted.select_related('site', 'location', 'tenant'), request=request
        )
        # An invalid filter must not end up showing the plans of every tenant
        floorplans = list(filterset.qs) if filterset.is_valid() else []
        self.add_search_data(request, floorplans)

        pk = request.GET.get('floorplan', '')
        selected = next((fp for fp in floorplans if str(fp.pk) == pk), None)

        return render(request, self.template_name, {
            'floorplans': floorplans,
            'filtered': not floorplans and permitted.exists(),
            'selected': selected,
            'explorer_config': explorer_config(request, selected),
        })

    @staticmethod
    def add_search_data(request, floorplans):
        racks = defaultdict(set)
        placements = FloorPlanItem.objects.filter(
            floorplan__in=floorplans, rack__in=Rack.objects.restrict(request.user, 'view')
        ).order_by().values_list('floorplan_id', 'rack_id', 'rack__name')
        for floorplan_id, rack_id, name in placements:
            racks[floorplan_id].add((name, rack_id))
        for fp in floorplans:
            names = [name for name, _pk in sorted(racks[fp.pk])]
            fp.visible_rack_count = len(names)
            fp.racks_json = json.dumps(names)
            fp.search_text = ' '.join(
                str(v) for v in (fp.name, fp.site, fp.location, fp.tenant, fp.description) if v
            )


class ExplorerPreviewView(LoginRequiredMixin, View):
    """SVG preview for the overview, loaded once the card scrolls into view."""

    def get(self, request, pk):
        floorplan = get_object_or_404(FloorPlan.objects.restrict(request.user, 'view'), pk=pk)
        return HttpResponse(render_preview_svg(floorplan), content_type='image/svg+xml')


class ExplorerDataView(LoginRequiredMixin, View):
    """All data for one floor plan, restricted to what the user may view."""

    def get(self, request):
        try:
            return self.get_data(request)
        except Http404:
            raise
        except Exception as exc:
            logger.exception('Visual Explorer: loading data failed')
            payload = {'error': f'{type(exc).__name__}: {exc}'}
            if request.user.is_superuser:
                payload['traceback'] = traceback.format_exc()
            return JsonResponse(payload, status=500)

    def get_data(self, request):
        floorplan = FloorPlan.objects.restrict(request.user, 'view').filter(
            pk=request.GET.get('floorplan') or 0
        ).select_related('site', 'location').first()
        if floorplan is None:
            raise Http404

        items = list(floorplan.items.all())
        rack_ids = {i.rack_id for i in items if i.rack_id}
        user = request.user

        racks = Rack.objects.restrict(user, 'view').filter(pk__in=rack_ids).select_related('role', 'tenant')
        rack_map = {r.pk: r for r in racks}

        devices = list(
            Device.objects.restrict(user, 'view').filter(rack_id__in=rack_map.keys())
            .select_related('device_type__manufacturer', 'role', 'tenant', 'parent_bay__device')
        )
        device_ids = {d.pk for d in devices}

        power = dict(
            PowerPort.objects.restrict(user, 'view').filter(device_id__in=device_ids)
            .order_by()
            .values_list('device_id')
            .annotate(draw=Sum(Coalesce('allocated_draw', 'maximum_draw')))
        )

        used_u = defaultdict(float)
        rack_power = defaultdict(float)
        device_count = defaultdict(int)
        for d in devices:
            device_count[d.rack_id] += 1
            rack_power[d.rack_id] += power.get(d.pk) or 0
            if d.position is not None and parent_device_id(d) is None:
                used_u[d.rack_id] += float(d.device_type.u_height)

        # Cables touching any device in scope, including the far ends outside the plan
        local_terms = CableTermination.objects.filter(_device_id__in=device_ids).values_list('cable_id', flat=True)
        terminations = (
            CableTermination.objects.filter(cable_id__in=local_terms)
            .select_related('cable', '_device', '_rack', 'termination_type')
            .prefetch_related('termination')
        )
        cables = {}
        external = {}
        for t in terminations:
            cable = t.cable
            entry = cables.setdefault(cable.pk, {
                'id': cable.pk,
                'label': cable.label or f'#{cable.pk}',
                'type': cable.type or '',
                'type_label': cable.get_type_display() if cable.type else '',
                'status': cable.status,
                'status_label': cable.get_status_display(),
                'color': f'#{cable.color}' if cable.color else '',
                'length': num(cable.length),
                'length_unit': cable.length_unit or '',
                'url': cable.get_absolute_url(),
                'a': [],
                'b': [],
            })
            term = t.termination
            port_name = getattr(term, 'name', None) or str(term) if term else _('Unknown')
            if t._device_id and t._device_id not in device_ids and t._device_id not in external:
                dev = t._device
                external[dev.pk] = {
                    'id': dev.pk,
                    'name': dev.name or str(dev),
                    'rack_id': None,
                    'rack_name': t._rack.name if t._rack else '',
                    'external': True,
                    'url': dev.get_absolute_url(),
                }
            entry['a' if t.cable_end == 'A' else 'b'].append({
                'device_id': t._device_id,
                'name': port_name,
                'kind': t.termination_type.model,
                'url': term.get_absolute_url() if term and hasattr(term, 'get_absolute_url') else '',
            })

        return JsonResponse({
            'floorplan': {
                'id': floorplan.pk,
                'name': floorplan.name,
                'site': str(floorplan.site),
                'location': str(floorplan.location) if floorplan.location else '',
                'width': floorplan.width,
                'depth': floorplan.depth,
                'grid_size': floorplan.grid_size,
                'background': floorplan.background_image.url if floorplan.background_image else None,
                'background_opacity': floorplan.background_opacity / 100,
                'url': floorplan.get_absolute_url(),
            },
            'items': [{
                'id': i.pk,
                'type': i.item_type,
                'label': i.label,
                'x': i.x, 'y': i.y, 'w': i.width, 'h': i.height,
                'rotation': i.rotation,
                'color': i.color,
                'z': i.z_index,
                'rack_id': i.rack_id if i.rack_id in rack_map else None,
            } for i in items],
            'racks': [{
                'id': r.pk,
                'name': r.name,
                'status': r.status,
                'status_label': r.get_status_display(),
                'status_color': r.get_status_color(),
                'role': r.role.name if r.role else '',
                'role_color': f'#{r.role.color}' if r.role and r.role.color else '',
                'tenant': str(r.tenant) if r.tenant else '',
                'u_height': r.u_height,
                'starting_unit': r.starting_unit,
                'desc_units': r.desc_units,
                'used_u': used_u[r.pk],
                'power': rack_power[r.pk],
                'device_count': device_count[r.pk],
                'url': r.get_absolute_url(),
            } for r in racks],
            'devices': [{
                'id': d.pk,
                'name': d.name or str(d),
                'rack_id': d.rack_id,
                'position': num(d.position),
                'u_height': float(d.device_type.u_height),
                'full_depth': d.device_type.is_full_depth,
                'face': d.face or '',
                'parent_id': parent_device_id(d),
                'model': d.device_type.model,
                'manufacturer': d.device_type.manufacturer.name,
                'role': d.role.name if d.role else '',
                'role_color': f'#{d.role.color}' if d.role and d.role.color else '',
                'status': d.status,
                'status_label': d.get_status_display(),
                'status_color': d.get_status_color(),
                'airflow': d.airflow or d.device_type.airflow or '',
                'power': power.get(d.pk) or 0,
                'url': d.get_absolute_url(),
            } for d in devices] + list(external.values()),
            'cables': list(cables.values()),
        })
