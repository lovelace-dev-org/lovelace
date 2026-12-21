from django.core import serializers
from django.db import models
from django.db.models import Q, JSONField
from django.template import loader
from django.urls import reverse
from django.utils.text import slugify
from django.utils.translation import gettext_lazy as _

import courses.models as cm

from utils.data import export_json, export_files, serialize_many_python, serialize_single_python
from utils.files import get_testfile_path, upload_storage
from utils.management import ExportImportMixin


class RoutineExercise(cm.ContentPage):
    answers_template = "routine_exercise/user-answers.html"
    default_answer_widget = "routine"
    answer_table_classes = "fixed"

    class Meta:
        verbose_name = "routine exercise"
        proxy = True

    def save(self, *args, **kwargs):
        if not self.slug:
            self.slug = self.get_url_name()
        else:
            self.slug = slugify(self.slug, allow_unicode=True)

        self.content_type = "ROUTINE_EXERCISE"
        super().save(*args, **kwargs)
        RoutineExerciseQuestion.objects.filter(exercise=self, routineexerciseanswer=None).delete()
        parents = cm.ContentPage.objects.filter(embedded_pages=self).distinct()
        for instance in cm.CourseInstance.objects.filter(
            Q(contentgraph__content=self) | Q(contentgraph__content__embedded_pages=self),
            frozen=False,
        ).distinct():
            self.update_embedded_links(instance)
            for parent in parents:
                parent.regenerate_cache(instance)

    def get_rendered_content(self, context):
        content = cm.ContentPage._get_rendered_content(self, context)
        t = loader.get_template("routine_exercise/routine-exercise-content-extra.html")
        return content + [("extra", t.render(context), -1, 0)]

    def get_question(self, context):
        return cm.ContentPage._get_question(self, context)

    def get_choices(self, revision=None):
        return

    def get_admin_change_url(self):
        adminized_type = self.content_type.replace("_", "").lower()
        return reverse(f"admin:routine_exercise_{adminized_type}_change", args=(self.id,))

    def get_staff_extra(self, context):
        """
        Adds a link to attempt management page to the task's staff tools.
        """

        options = cm.ContentPage.get_staff_extra(self, context)
        options.append((
            _("Manage backends"),
            "routine-backends",
            "side-panel",
            reverse("routine_exercise:routine_backend_panel", kwargs={
                "course": context["course"],
                "instance": context["instance"],
                "content": self,
            })
        ))
        options.append((
            _("Manage templates"),
            "routine-templates",
            "side-panel",
            reverse("routine_exercise:routine_template_panel", kwargs={
                "course": context["course"],
                "instance": context["instance"],
                "content": self,
            })
        ))
        return options

    def get_user_answers(self, user, instance, ignore_drafts=True):
        if instance is None:
            answers = RoutineExerciseAnswer.objects.filter(
                question__exercise=self, question__user=user
            ).prefetch_related("question", "question__template")
        else:
            answers = RoutineExerciseAnswer.objects.filter(
                question__exercise=self, question__user=user, question__instance=instance
            ).prefetch_related("question", "question__template")

        return answers

    def re_evaluate(self, link, user, instance):
        from utils.exercise import update_completion

        progress = RoutineExerciseProgress.objects.filter(
            exercise=self, user=user, instance=instance, completed=True
        ).first()

        if not progress:
            return

        evaluation = {
            "evaluation": True,
            "points": progress.points,
            "max": progress.max_points,
        }
        try:
            answer_date = (
                RoutineExerciseAnswer.objects.filter(
                    question__exercise=self,
                    question__user=user,
                    question__instance=instance,
                    correct=True,
                )
                .order_by("-answer_date")
                .first()
                .answer_date
            )
        except AttributeError:
            return

        update_completion(self, link, instance, user, evaluation, answer_date)

    def save_answer(self, user, ip, answer, files, instance, revision):
        pass

    def check_answer(self, link, user, answer, files, answer_object):
        pass

    def save_evaluation(self, user, evaluation, answer_object):
        pass

    def export(self, instance, export_target):
        super(cm.ContentPage, self).export(instance, export_target)
        self.export_answer_widget(instance, export_target)
        export_json(
            serialize_single_python(self.routineexercisebackendcommand),
            f"{self.slug}_command",
            export_target,
        )
        export_json(
            serialize_many_python(self.routineexercisetemplate_set.get_queryset()),
            f"{self.slug}_templates",
            export_target,
        )
        for backend in RoutineExerciseBackendFile.objects.filter(exercise=self):
            backend.export(instance, export_target)


class RoutineBackendManager(models.Manager):

    def get_by_natural_key(self, exercise_slug, filename):
        return self.get(exercise__slug=exercise_slug, filename=filename)

class RoutineExerciseBackendFile(models.Model, ExportImportMixin):
    class Meta:
        unique_together = ("exercise", "filename")
        verbose_name = "routine exercise backend file"
        verbose_name_plural = "routine exercise backend files"

    objects = RoutineBackendManager()

    exercise = models.ForeignKey(RoutineExercise, on_delete=models.CASCADE)
    filename = models.CharField(max_length=255, blank=True)
    fileinfo = models.FileField(max_length=255, upload_to=get_testfile_path, storage=upload_storage)

    def natural_key(self):
        return (self.exercise.slug, self.filename)

    def export(self, instance, export_target):
        super().export(instance, export_target)
        export_files(self, export_target, "backend")

class RoutineCommandManager(models.Manager):

    def get_by_natural_key(self, exercise_slug):
        return self.get(exercise__slug=exercise_slug)


class RoutineExerciseBackendCommand(models.Model):
    class Meta:
        verbose_name = "routine exercise backend command"

    objects = RoutineCommandManager()

    exercise = models.OneToOneField(RoutineExercise, on_delete=models.CASCADE)
    command = models.TextField()

    def natural_key(self):
        return [self.exercise.slug]


class RoutineTemplateManager(models.Manager):

    def get_by_natural_key(self, exercise_slug, variant, question_class):
        return self.get(
            exercise__slug=exercise_slug,
            variant=variant,
            question_class=question_class
        )


class RoutineExerciseTemplate(models.Model):
    class Meta:
        unique_together = ("exercise", "variant", "question_class")
        verbose_name = "routine exercise template"
        verbose_name_plural = "routine exercise templates"

    objects = RoutineTemplateManager()

    exercise = models.ForeignKey(RoutineExercise, on_delete=models.CASCADE)
    content = models.TextField()
    question_class = models.PositiveIntegerField()
    variant = models.PositiveIntegerField()

    def natural_key(self):
        return [self.exercise.slug, self.variant, self.question_class]

    def save(self, *args, **kwargs):
        if self.variant is None:
            previous = RoutineExerciseTemplate.objects.filter(
                exercise=self.exercise,
                question_class=self.question_class
            ).order_by("-variant").first()
            if previous and previous.variant is not None:
                self.variant = previous.variant + 1
            else:
                self.variant = 0
        super().save(*args, **kwargs)


class RoutineExerciseQuestion(models.Model):
    exercise = models.ForeignKey(RoutineExercise, on_delete=models.CASCADE)
    instance = models.ForeignKey(cm.CourseInstance, null=True, on_delete=models.SET_NULL)
    user = models.ForeignKey(cm.User, on_delete=models.CASCADE)
    revision = models.PositiveIntegerField(null=True)
    language_code = models.CharField(max_length=7)
    question_class = models.PositiveIntegerField()
    template = models.ForeignKey(RoutineExerciseTemplate, null=True, on_delete=models.SET_NULL)
    generated_json = JSONField()
    date_generated = models.DateTimeField()


class RoutineExerciseAnswer(models.Model):
    question = models.OneToOneField(RoutineExerciseQuestion, on_delete=models.CASCADE)
    correct = models.BooleanField(null=True)
    answer_date = models.DateTimeField()
    given_answer = models.TextField(blank=True)
    task_id = models.CharField(max_length=36, null=True, blank=True)


class RoutineExerciseProgress(models.Model):
    class Meta:
        unique_together = ("exercise", "instance", "user")

    exercise = models.ForeignKey(RoutineExercise, on_delete=models.CASCADE)
    instance = models.ForeignKey(cm.CourseInstance, null=True, on_delete=models.SET_NULL)
    user = models.ForeignKey(cm.User, on_delete=models.CASCADE)
    completed = models.BooleanField(default=False)
    progress = models.CharField(max_length=255)
    points = models.DecimalField(default=0, max_digits=5, decimal_places=2)
    max_points = models.PositiveIntegerField(default=1)


cm.ContentPage.register_content_type(
    "ROUTINE_EXERCISE", RoutineExercise, None, RoutineExerciseAnswer
)

cm.UserProfile.register_user_data_model(RoutineExerciseProgress, ["user"])
cm.UserProfile.register_user_data_model(RoutineExerciseQuestion, ["user"])

def export_models(instance, export_target):
    pass

def get_import_list():
    return [
        (RoutineExerciseBackendCommand, False),
        (RoutineExerciseBackendFile, False),
        (RoutineExerciseTemplate, False),
    ]

def get_content_follows():
    return [
        "routineexercisetemplate_set",
        "routineexercisebackendfile_set",
        "routineexercisebackendcommand",
    ]
