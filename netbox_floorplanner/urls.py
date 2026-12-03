from django.urls import include, path
from utilities.urls import get_model_urls

from . import views  # noqa: F401 – registers the model views
from .explorer import ExplorerDataView, ExplorerPreviewView, ExplorerView

urlpatterns = (
    path('explorer/', ExplorerView.as_view(), name='explorer'),
    path('explorer/data/', ExplorerDataView.as_view(), name='explorer_data'),
    path('explorer/preview/<int:pk>/', ExplorerPreviewView.as_view(), name='explorer_preview'),
    path('floorplans/', include(get_model_urls('netbox_floorplanner', 'floorplan', detail=False))),
    path('floorplans/<int:pk>/', include(get_model_urls('netbox_floorplanner', 'floorplan'))),
)
