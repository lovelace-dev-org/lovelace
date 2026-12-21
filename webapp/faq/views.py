import secrets
import reversion
from django.urls import reverse

from django.conf import settings
from django.core.cache import caches
from django.http import (
    HttpResponse,
    HttpResponseBadRequest,
    HttpResponseForbidden,
    HttpResponseNotAllowed,
    HttpResponseNotFound,
    JsonResponse,
)
from django.utils.translation import gettext as _
from django.shortcuts import render
from django.views.decorators.cache import never_cache
from redis.exceptions import RedisError

from .chat_function import generate_random_student_id, handle_incoming_message

from faq.models import FaqQuestion, FaqToInstanceLink
from faq.forms import FaqQuestionForm
from faq.utils import regenerate_content_cache, render_panel
from courses.models import ContentGraph, CourseEnrollment, CourseInstance, EmbeddedLink
from utils.access import (
    accessible_courses,
    ensure_permission,
    ensure_enrolled_or_permission,
    ensure_logged_in,
    block_in_exam_mode,
    get_staff_role,
)



def get_faq_panel(request, course, instance, exercise):
    preopen_hooks = request.GET.getlist("preopen")
    return HttpResponse(render_panel(request, course, instance, exercise, preopen_hooks))


@ensure_permission("permit_edit_content")
def save_question(request, course, instance, exercise):
    if request.method != "POST":
        return HttpResponseNotAllowed(["POST"])

    if instance.frozen:
        return HttpResponseForbidden(_("Cannot edit FAQ for frozen instance"))

    try:
        question = FaqQuestion.objects.filter(hook=request.POST["hook"]).first()
    except KeyError:
        return HttpResponseBadRequest()

    if request.POST["action"] == "create":
        form = FaqQuestionForm(request.POST)
    else:
        form = FaqQuestionForm(request.POST, instance=question)

    if not form.is_valid():
        errors = form.errors.get_json_data()
        return JsonResponse({"errors": errors}, status=400)

    with reversion.create_revision():
        saved_question = form.save(commit=True)
        reversion.set_user(request.user)
    if question is None:
        link = FaqToInstanceLink(
            question=saved_question,
            instance=instance,
            exercise=exercise,
        )
        link.save()
    regenerate_content_cache(instance, exercise)
    content = render_panel(request, course, instance, exercise)
    return JsonResponse({"content": content})


@ensure_permission("permit_edit_content")
def get_editable_question(request, course, instance, exercise, hook):
    try:
        question = FaqQuestion.objects.get(hook=hook)
    except FaqQuestion.DoesNotExist:
        return HttpResponseNotFound()

    return JsonResponse(
        {"question": question.question, "answer": question.answer, "hook": question.hook}
    )


@ensure_permission("permit_edit_content")
def link_question(request, course, instance, exercise):
    try:
        question = FaqQuestion.objects.get(
            hook=request.POST["question_select"],
        )
    except FaqQuestion.DoesNotExist:
        return HttpResponseNotFound()

    link = FaqToInstanceLink(
        exercise=exercise,
        instance=instance,
        question=question,
    )
    link.save()
    regenerate_content_cache(instance, exercise)
    content = render_panel(request, course, instance, exercise)
    return JsonResponse({"content": content})


@ensure_permission("permit_edit_content")
def unlink_question(request, course, instance, exercise, hook):
    if request.method != "POST":
        return HttpResponseNotAllowed(["POST"])

    try:
        FaqToInstanceLink.objects.get(
            instance=instance, exercise=exercise, question__hook=hook
        ).delete()
    except FaqToInstanceLink.DoesNotExist:
        return HttpResponseNotFound(_("The question is not linked"))

    regenerate_content_cache(instance, exercise)
    return HttpResponse(status=204)

# =====================================================================
# TEACHER CHAT DASHBOARD VIEW
# =====================================================================
def chat_student_names(viewer, instance):
    users = {
        enrollment.student
        for enrollment in CourseEnrollment.objects.filter(instance=instance)
        .select_related("student")
    }
    if instance.course.staff_group:
        users.update(instance.course.staff_group.user_set.all())
    if instance.course.main_responsible:
        users.add(instance.course.main_responsible)
    users.add(viewer)
    return {
        generate_random_student_id(user.id, instance.id): user.username
        for user in users
    }


def chat_course_instances(user, current):
    instances = CourseInstance.objects.filter(
        course__in=accessible_courses(user)
    ).select_related("course").order_by("course__name", "-start_date", "name")
    return [
        (
            f"{other.course.name} / {other.name}",
            reverse(
                "faq:teacher_chat_dashboard",
                kwargs={"course": other.course, "instance": other},
            ),
            other.id == current.id,
        )
        for other in instances
    ]


@ensure_permission("permit_messages")
def teacher_chat_dashboard(request, course, instance):
    """
    Renders the central teacher dashboard.
    Restricted to staff members only using the local @ensure_staff decorator.

    Chat room names contain content slugs ("<instance>-<exercise>"); a
    slug-to-name lookup of this instance's content lets the dashboard show
    human-readable room labels.
    """
    exercise_titles = {
        slug: name
        for slug, name
        in ContentGraph.objects.filter(instance=instance)
        .select_related("content")
        .values_list("content__slug", "content__name")
        if slug
    }
    exercise_titles.update(
        (slug, name)
        for slug, name
        in EmbeddedLink.objects.filter(instance=instance)
        .values_list("embedded_page__slug", "embedded_page__name")
        if slug
    )
    exercise_urls = {}

    for node in ContentGraph.objects.filter(
        instance=instance
    ).select_related("content"):
        if node.content and node.content.slug:
            exercise_urls[node.content.slug] = reverse(
                "courses:content",
                kwargs={
                    "course": course,
                    "instance": instance,
                    "content": node.content,
                },
            )

    for link in EmbeddedLink.objects.filter(
        instance=instance
    ).select_related("parent", "embedded_page"):
        exercise_urls.setdefault(
            link.embedded_page.slug,
            reverse(
                "courses:content",
                kwargs={
                    "course": course,
                    "instance": instance,
                    "content": link.parent,
                },
            ),
        )

    student_names = {}
    if settings.CHAT_HMAC_SECRET:
        student_names = chat_student_names(request.user, instance)
    context = {
        'course': course,
        'instance': instance,
        'exercise_titles': exercise_titles,
        'exercise_urls': exercise_urls,
        'student_names': student_names,
        'course_instances': chat_course_instances(request.user, instance),
    }
    return render(request, 'faq/teacher_chat_dashboard.html', context)



@never_cache
@ensure_logged_in
@block_in_exam_mode
@ensure_enrolled_or_permission("permit_messages")
def get_chat_ticket(request, course, instance, exercise):
    if request.method != "GET":
        return HttpResponseNotAllowed(["GET"])

    ticket_key = secrets.token_urlsafe(64)

    student_id = generate_random_student_id(
        request.user.id,
        instance.id
    )
    is_staff = bool(get_staff_role(request.user, instance))

    ticket = {
    "purpose": "chat",
    "student_id": student_id,
    "is_staff": is_staff,
    "course_instance_id": instance.id,
    "instance": instance.slug,
    "room": f"{instance.slug}-{exercise.slug}",
}

    cache = caches["ws_tickets"]

    try:
        cache.set(
            ticket_key,
            ticket,
            settings.WS_TICKET_EXPIRY
        )
    except RedisError:
        return JsonResponse({
            "error": "Chat ticket backend unavailable."
        }, status=503)

    return JsonResponse({
        "ticket": ticket_key,
        # The sender the chat backend assigns to this user's messages, so
        # the browser can highlight its own messages locally.
        "sender": "Teacher" if is_staff else student_id,
        "url": settings.CHAT_WS_URL,
    })


@never_cache
@ensure_logged_in
@block_in_exam_mode
@ensure_permission("permit_messages")
def get_teacher_chat_ticket(request, course, instance):
    if request.method != "GET":
        return HttpResponseNotAllowed(["GET"])

    ticket_key = secrets.token_urlsafe(64)

    ticket = {
    "purpose": "teacher_chat",
    "is_staff": bool(get_staff_role(request.user, instance)),
    "course_instance_id": instance.id,
    "instance": instance.slug,
}

    cache = caches["ws_tickets"]

    try:
        cache.set(
            ticket_key,
            ticket,
            settings.WS_TICKET_EXPIRY
        )
    except RedisError:
        return JsonResponse({
            "error": "Chat ticket backend unavailable."
        }, status=503)

    return JsonResponse({
        "ticket": ticket_key,
        "url": settings.CHAT_WS_URL,
    })