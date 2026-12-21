# =====================================================================
# CHAT FUNCTION
# =====================================================================
import hashlib
import hmac
from django.conf import settings
from django.core.exceptions import ImproperlyConfigured


def generate_random_student_id(user_id, course_instance_id):
    """
    Generates a pseudonymous student ID using HMAC-SHA256.
    """

    if not user_id or not course_instance_id:
        return "User-Anonymous"

    secret_key = settings.CHAT_HMAC_SECRET

    if not secret_key:
        raise ImproperlyConfigured("CHAT_HMAC_SECRET is not configured")

    hash_digest = hmac.new(
        secret_key.encode("utf-8"),
        f"{course_instance_id}:{user_id}".encode("utf-8"),
        hashlib.sha256
    ).hexdigest()

    short_id = hash_digest[:16]

    return f"Student-{short_id}"


def handle_incoming_message(user, message_text, course_instance_id):
    """
    Placeholder function for processing messages sent from the chat box.
    can expand this later
    """
    display_name = generate_random_student_id(user.id, course_instance_id)
    
    
    return {
        'status': 'success',
        'sender': display_name,
        'message': message_text
    }