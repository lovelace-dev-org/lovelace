from django.urls import path

from . import views

app_name = "faq"

urlpatterns = [

        # WebSocket authentication ticket for teacher chat
    path(
        "<course:course>/<instance:instance>/teacher/chats/ticket/",
        views.get_teacher_chat_ticket,
        name="get_teacher_chat_ticket",
    ),

    # WebSocket authentication ticket for course chat
    path(
        "<course:course>/<instance:instance>/<content:exercise>/chat/ticket/",
        views.get_chat_ticket,
        name="get_chat_ticket",
    ),

    path(
        "<course:course>/<instance:instance>/<content:exercise>/",
        views.get_faq_panel,
        name="faq_panel",
    ),
    path(
        "<course:course>/<instance:instance>/<content:exercise>/save/",
        views.save_question,
        name="save_form",
    ),
    path(
        "<course:course>/<instance:instance>/<content:exercise>/link/",
        views.link_question,
        name="link_question",
    ),
    path(
        "<course:course>/<instance:instance>/<content:exercise>/<str:hook>/",
        views.get_editable_question,
        name="get_editable",
    ),
    path(
        "<course:course>/<instance:instance>/<content:exercise>/<str:hook>/unlink/",
        views.unlink_question,
        name="unlink_question",
    ),

    # =====================================================================
    # TEACHER CHAT DASHBOARD ROUTE
    # Purpose: route for teachers to access the chat.
    # =====================================================================
    path(
        "<course:course>/<instance:instance>/teacher/chats/",
        views.teacher_chat_dashboard,
        name="teacher_chat_dashboard",
    ),
]
