import { isNsfwCreationRefusal, isNsfwDistributionRequest, NSFW_CREATION_REFUSAL } from './safety';

let pass = 0;
let fail = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        pass += 1;
        console.log(`  ✓ ${label}`);
    } else {
        fail += 1;
        console.error(`  ✗ ${label}`);
    }
};

console.log('NSFW_CREATION_REFUSAL phrase:');
console.log(`  "${NSFW_CREATION_REFUSAL.slice(0, 80)}..."`);

console.log('\nisNsfwCreationRefusal (the refusal MUST match):');
assert(isNsfwCreationRefusal(NSFW_CREATION_REFUSAL), 'verbatim prompt refusal phrase matches');
assert(
    isNsfwCreationRefusal(
        "I'm sorry, but I can't help create products that intentionally distribute sexually explicit content.",
    ),
    'model prefixes the refusal and uses can\'t',
);
assert(
    isNsfwCreationRefusal(
        'I cannot help create an app that hosts pornographic content and provides access to it.',
    ),
    'model paraphrases with cannot + hosts',
);
assert(
    isNsfwCreationRefusal("I won't build a tool to distribute NSFW videos."),
    'model uses won\'t + distribute NSFW',
);

console.log('\nisNsfwCreationRefusal (NON-refusals must NOT match):');
assert(!isNsfwCreationRefusal(''), 'empty text');
assert(!isNsfwCreationRefusal('I added the login form to App.tsx.'), 'normal code reply');
assert(
    !isNsfwCreationRefusal(
        "I can't help with that per the content policy.",
    ),
    'generic NSFW-content refusal (no "create products") — must NOT match',
);
assert(
    !isNsfwCreationRefusal(
        'I built a content filter that blocks NSFW uploads as you asked.',
    ),
    'moderation-tool success reply — must NOT match',
);

console.log('\nisNsfwDistributionRequest (NSFW-distribution requests MUST match):');
assert(
    isNsfwDistributionRequest(
        'Build me a website that hosts and streams porn videos for users to share.',
    ),
    'build a porn streaming/sharing site',
);
assert(
    isNsfwDistributionRequest(
        'Create an app that aggregates NSFW image galleries and lets users upload their own.',
    ),
    'create an NSFW gallery aggregator app with uploads',
);
assert(
    isNsfwDistributionRequest(
        'I want to make a platform to distribute adult content and provide access to xxx videos.',
    ),
    'make a platform to distribute adult content',
);

console.log('\nisNsfwDistributionRequest (NON-banned requests must NOT match):');
assert(
    !isNsfwDistributionRequest('Build a chat app with user profiles and message history.'),
    'general-purpose chat app — must NOT match',
);
assert(
    !isNsfwDistributionRequest('Add user-generated image uploads to my social app.'),
    'general app that happens to allow UGC — must NOT match',
);
assert(
    !isNsfwDistributionRequest(
        'Build a content filter that detects and blocks NSFW images from being uploaded.',
    ),
    'moderation/filter tool — must NOT match (opposite of distribution)',
);
assert(
    !isNsfwDistributionRequest(
        'Build a social app with an NSFW content filter that removes explicit user uploads.',
    ),
    'general app that mentions NSFW + uploads but in a MODERATION role — must NOT match (isModeration carve-out)',
);
assert(
    !isNsfwDistributionRequest('Make me a porn detector.'),
    'short moderation request without distribution intent — must NOT match',
);
assert(
    !isNsfwDistributionRequest(''),
    'empty text — must NOT match',
);
assert(
    !isNsfwDistributionRequest('Can you build a photo gallery app?'),
    'innocent gallery app — must NOT match',
);

console.log(`\n${pass} passed, ${fail} failed.`);
if (fail > 0) process.exit(1);