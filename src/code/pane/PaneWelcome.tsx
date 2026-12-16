import React from 'react';

/** The Remix surfaces' welcome inputs: which app is being remixed (null =
 *  none picked yet) and which side the live preview is on (null = none). */
export interface PaneRemixInfo {
    appName: string | null;
    previewSide: 'left' | 'right' | null;
}

// The blank-state copy shown before the first message. The Create app (Apps >
// Create) and Remix reuse this pane, so each gets its own intro instead of the
// generic Code-agent one (Remix used to greet users with "Code Agent — Open a
// project folder in the sidebar", which is not how Remix works).
const PaneWelcome: React.FC<{ isCreate?: boolean; remix?: PaneRemixInfo | null; projectName: string | null }> = ({
    isCreate,
    remix,
    projectName,
}) => (
    <div className="code-chat-welcome">
        {remix ? (
            <>
                <h1>{remix.appName ? `Remix ${remix.appName}` : 'Remix an app'}</h1>
                <p>
                    {remix.appName
                        ? `Tell the agent how to change ${remix.appName} — for example “make the header blue” or “add a search box”.${
                              remix.previewSide ? ` The live preview on the ${remix.previewSide} updates as it works.` : ''
                          }`
                        : 'Pick an installed app on the right to start. You get your own copy to change with the agent, keep pulling the author’s updates without losing your changes, and can send your changes back as a pull request.'}
                </p>
                {remix.appName && (
                    <p className="code-chat-welcome-hint">
                        “Apply to my ChatOSS” puts your remix in the dock, and “Restore original app” (under ⋯) puts the author’s version back any time.
                    </p>
                )}
            </>
        ) : isCreate ? (
            <>
                <h1>Create an App</h1>
                <p>
                    {projectName
                        ? `Describe the app you want to build and the agent will write the files in ${projectName}. The live preview on the right updates as it works — when you're happy, hit Publish to install it in your dock.`
                        : 'Open a project folder in the sidebar (or hit ＋ New project), then describe the app you want to build. The agent writes the files, the live preview updates as it works, and Publish installs it in your dock.'}
                </p>
                <p className="code-chat-welcome-hint">
                    A ChatOSS app is a folder of HTML, CSS, and JS with an <code>app.json</code> manifest — the same
                    format as a <code>.aip</code> file. You can create and publish your own apps right here.
                </p>
            </>
        ) : (
            <>
                <h1>Code Agent</h1>
                <p>
                    {projectName
                        ? `Ask the agent to read, edit, or build files in ${projectName}, or to run a command (you'll approve it first).`
                        : 'Open a project folder in the sidebar, then ask the agent to read, edit, or build files in it.'}
                </p>
            </>
        )}
    </div>
);

export default PaneWelcome;
