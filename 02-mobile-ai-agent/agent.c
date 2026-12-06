#include <stdio.h>
#include <string.h>

enum { TEXT_BYTES = 1024, KNOWLEDGE_BYTES = 256, SUMMARY_BYTES = 512 };

static int read_line(char *line, size_t capacity) {
    if (!fgets(line, (int)capacity, stdin)) return 0;
    size_t length = strlen(line);
    if (length < 2 || line[length - 1] != '\n') return 0;
    line[length - 1] = '\0';
    return 1;
}

static int valid_label(const char *label) {
    return !strcmp(label, "schedule") || !strcmp(label, "supplies") || !strcmp(label, "other");
}

int main(void) {
    char action[16], stage[16], label[16];
    if (!read_line(action, sizeof action) || !read_line(stage, sizeof stage) ||
        !read_line(label, sizeof label)) return 64;

    int classify = !strcmp(stage, "classify");
    int summarize = !strcmp(stage, "summarize");
    if ((!classify && !summarize) ||
        (classify && strcmp(label, "-")) || (summarize && !valid_label(label))) return 64;

    if (!strcmp(action, "plan")) {
        char text[TEXT_BYTES + 2], knowledge[KNOWLEDGE_BYTES + 2];
        if (!read_line(text, sizeof text) || !read_line(knowledge, sizeof knowledge) ||
            getchar() != EOF) return 64;
        if (classify) return printf("classify\n%s\n", text) < 0;
        return printf("summarize\n%s\n%s\n%s\n", label, text, knowledge) < 0;
    }

    if (strcmp(action, "apply")) return 64;
    char answer[SUMMARY_BYTES + 2];
    if (!read_line(answer, sizeof answer) || getchar() != EOF) return 64;
    if (classify) {
        if (!valid_label(answer)) return 64;
        return printf("summarize\n%s\n", answer) < 0;
    }
    return printf("done\n%s\n%s\n", label, answer) < 0;
}
