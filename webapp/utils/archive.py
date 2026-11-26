import datetime
import os.path
from collections import defaultdict
from django.core.exceptions import ObjectDoesNotExist
from django.db import models, transaction
from django.db.models.query import QuerySet
from reversion.models import Version, Revision
from reversion import revisions
import reversion


def load_revision(revision_id):
    """
    Loads revisioned data into a dictionary, grouped by model. Uses model name in lowercase
    as dictionary keys. Each version in the revision is grouped into the corresponding model key
    by adding it to a list. The object added to the list is a DeserializedObject. This has two
    attributes of note:
    # object - this contains the deserialized object, as an instance of the model class
    # m2m_data - this contains lists of M2M relations for the object as IDs

    Since the data is never loaded into the database, the code using this function is responsible
    for reconstructing relationships between the returned objects using back references and m2m data
    as needed.

    It is possible for a revision to contain versions of unrelated objects if they have been saved
    together. The best practice when loading revisions is to filter through the results and only
    use ones that are referenced in the use context.
    """

    revision = Revision.objects.get(id=revision_id)
    by_model = defaultdict(list)
    for ver in revision.version_set.get_queryset():
        ver_obj = ver._object_version
        by_model[ver_obj.object._meta.model_name].append(ver_obj)

    return by_model

def get_archived_field(main_obj, revision_id, model_name, backref):
    """
    Convenience function to get archived contents for one field. The field can
    be any _set attribute from the parent object's follow options, or "self" to
    get archived copy of the object itself.
    """

    revision_models = load_revision(revision_id)
    result = []
    for obj in revision_models[model_name]:
        if getattr(obj.object, backref, None) == main_obj:
            result.append(obj.object)

    return result


def get_single_archived(model_instance, revision_id):
    """
    Gets an archived instance of a model instance without doing a
    revert-rollback on the database. Please note that this does not revert
    relationships! Referencing to other models through any relationship type
    attributes in the returned object will refer to most recent set of related
    models. If you need archived version of related objects listing, please use
    get_archived_instances or get_archived_field.
    """

    try:
        return (
            Version.objects.get_for_object(model_instance)
            .get(revision=revision_id)
            ._object_version.object
        )
    except Version.DoesNotExist:
        return model_instance


def find_version_with_filename(model_instance, field, name):
    """
    Finds a version object where the (fileinfo) field had a specific filename.
    Usually used to determine if there ever was a version where the field had
    the given value.
    """

    for version in Version.objects.get_for_object(model_instance):
        if os.path.basename(version.field_dict[field].name) == name:
            return version
    return None


def find_latest_version(model_instance, before=None):
    """
    Finds the latest version object for the given model instance. If the
    optional before (DateTime instance) parameter is set, the returned
    version will be the latest revision that is dated before the given time.
    """

    versions = Version.objects.get_for_object(model_instance)
    if before:
        versions = versions.filter(revision__date_created__lte=before)
    return versions.latest("revision__date_created")


def squash_revisions(model_instance, hours):
    """
    Finds versions of model_instance that are not older than given number of hours
    and deletes all but the latest of them. Use this in tools that are likely to create
    a lot of revisions when content is being edited.
    """

    now = datetime.datetime.now()
    span = datetime.timedelta(hours=hours)
    try:
        versions = Version.objects.get_for_object(model_instance)
    except reversion.errors.RegistrationError:
        # We're trying to squash revisions for a model that's not in version control
        # therefore do nothing
        return

    latest = versions.latest("revision__date_created")
    versions.filter(revision__date_created__gte=now-span).exclude(id=latest.id).delete()


