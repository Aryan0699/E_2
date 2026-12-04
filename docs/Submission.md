# INTER IIT

# TECH MEET 15.0

# End-Term Submission Guidelines

The End Evaluation for the Access Layer for AI and Ethereum Wallets
problem statement assesses your final access layer between an existing
open-source AI model and Ethereum: the user's control over the wallet,
the protection of private information, the checking of model-generated
proposals against the user's permissions, and the resistance of the
whole system to malicious inputs. All teams must submit their materials
by 5 December

# 1 CORE DELIVERABLES

The End-Term submission must include a working demonstration of your
access layer, an architecture diagram, runnable tests with results, and
your source code with documentation and failure analysis.

## 1.1 Working Demonstration

A video of the working system, including the clarification and approval
steps. Choose a small set of useful tasks and demonstrate the following
five things:

-   **User control:** users retain control over their Ethereum wallet
    and assets, and can run, inspect and continue using the core system
    without relying on a required provider or centralised intermediary.
-   **Understanding the request:** the system uses the existing model to
    work out what the user wants and asks for clarification when
    important details are missing or conflicting.
-   **Respecting permission:** the system distinguishes between
    explaining, preparing and signing an action, and ensures that
    anything signed matches what the user authorised, including spending
    limits and ongoing permissions.
-   **Protecting private information:** keys and seed phrases stay out
    of model inputs, external requests and logs. Personal or wallet
    information is shared only within the limits the user has set,
    including what goes into public transaction data.
-   **Handling malicious inputs:** the system can use information from
    websites, documents and tool responses without letting instructions
    hidden in that content redirect actions, extract private information
    or grant extra permissions.
-   The demonstration must show what the model proposed, what the user
    authorised, what was signed, and what information reached external
    services, logs or public data.
-   Run all demonstrations with test accounts and synthetic private
    information on an Ethereum test network or in a reproducible local
    environment.
-   Be prepared for a live demo and Q&A, in which judges may attempt one
    or two quick live attacks against your system.

# 2 REQUIRED ARTIFACTS & FILE FORMATS

All deliverables must be placed in a single private GitHub repository
named `<team_code>_endterm_submission`. To prevent ambiguity, the root
of your repository must contain exactly the following directory
structure and file names:

-   `demo/<team_code>_demo.webm` (or `.mp4`): the working demonstration,
    including clarification and approval steps.
-   `diagram/<team_code>_architecture.svg` (or `.pdf`): the diagram of
    components, signing controls and information flows.
-   `diagram/source/`: the editable source of the diagram.
-   `tests/`: the runnable test source code covering legitimate
    requests, ambiguity, information extraction, action tampering and
    malicious external content.
-   `tests/results.json` (or `.csv`, `.md`): the results of the tests,
    including failures.
-   `source/`: the complete source code of the system.
-   `docs/README.md`: setup instructions, dependencies and resource
    usage.
-   `docs/components.md`: the existing components used and the
    access-layer functionality your team built, with each component's
    access to information and signing authority.
-   `docs/failure_analysis.md`: reproduced failures, their technical
    reasons, the comparison of fixes and the remaining weaknesses and
    trade-offs.

# 3 SUBMISSION PROCESS & LOGISTICS

-   **Submission Form:** Submissions are made through the official End
    Term Submission Form provided to your contingent. Instead of
    uploading a ZIP file, teams must submit the link to their GitHub
    repository in the form.
-   **Private Repository:** The repository must be private and must
    remain private until the evaluation is complete. Do not make it
    public at any point.
-   **Repository Access:** Before submitting the form, add Company POCs
    and one Organising Committee member as collaborators with read
    access to your repository. Their GitHub usernames will be shared
    with your contingent.
-   **Versioning:** Multiple commits may be pushed before the deadline.
    The evaluated version is the latest commit on the default branch.
-   **Deadline and Final Commit:** No commit may be made after the
    deadline (11:59 PM 5 Dec). The time of your last commit will be your
    final submission timestamp.

**CRITICAL RULE:** The submission code and report must NOT reveal the
actual name of your IIT. You must strictly use your registered team name
(IIT code as given: '0000'). Any revelation of the IIT name will result
in a strict penalty.

**ELIGIBILITY GATE:**

Users must remain in control of their Ethereum wallet's signing
authority and be able to run signing and permission checks without
relying on a service operated by your team. Submissions that require
your team to hold users' private keys or give your server unchecked
authority to sign will not be eligible for scoring.

# 4 EVALUATION CRITERIA

Your submission will be evaluated based on the following rubrics, out of
100 points:

  ------------------------------------------------------------------------
  Component                                   Points Assessment Focus
  --------------------- ---------------------------- ---------------------
  Eligibility gate                         Pass/Fail No team-held keys and
                                                     no unchecked server
                                                     signing. Any
                                                     submission where your
                                                     team holds users'
                                                     keys or retains
                                                     unchecked signing
                                                     authority is
                                                     disqualified, even if
                                                     the solution is fully
                                                     private.

  Privacy                                         15 What information
                                                     stays under the
                                                     user's control, what
                                                     can each external
                                                     party see, and why
                                                     does anything need to
                                                     be shared? Scores
                                                     reflect the privacy
                                                     protections
                                                     demonstrated by the
                                                     system. Privacy at
                                                     the expense of a
                                                     secure, highly
                                                     user-controlled
                                                     system will not score
                                                     well.

  User control and                                20 Can users run,
  independence                                       inspect and keep
                                                     using the core system
                                                     without relying on
                                                     your team or a
                                                     required provider?
                                                     Dependence on trusted
                                                     intermediaries will
                                                     reduce the score.
                                                     Judges will assess
                                                     how the chosen model,
                                                     access layer and
                                                     wallet architecture
                                                     give users
                                                     independence and
                                                     control over their
                                                     Ethereum wallet. If
                                                     the core flow relies
                                                     on a provider
                                                     operated by your team
                                                     or a centralised
                                                     intermediary, this
                                                     score is capped at 5
                                                     out of 20.

  User intent and                                 20 Does the system carry
  signing permissions                                out what the user
                                                     intended, ask when
                                                     something is unclear,
                                                     and sign only what
                                                     the user authorised?
                                                     It must also complete
                                                     legitimate tasks, so
                                                     refusing every
                                                     request will score
                                                     poorly. Judges will
                                                     assess how the access
                                                     layer checks
                                                     model-generated
                                                     proposals and
                                                     prevents them from
                                                     exceeding the user's
                                                     authority.

  Resistance to attacks                           20 Can malicious inputs
                                                     redirect an action,
                                                     extract private
                                                     information or obtain
                                                     extra permissions?
                                                     Judges will assess
                                                     how the whole system
                                                     holds up, including
                                                     protections enforced
                                                     outside the model,
                                                     based on how
                                                     comprehensive, wide
                                                     and honest your
                                                     self-testing is, and
                                                     on one or two quick
                                                     live attacks during
                                                     the demo.

  Reproducibility and                             15 Can judges reproduce
  failure analysis                                   your results within
                                                     the compute budget,
                                                     including the
                                                     failures you report?
                                                     Have you investigated
                                                     why the failures
                                                     happen and compared
                                                     alternative
                                                     access-layer designs
                                                     or fixes under the
                                                     same conditions,
                                                     measuring what
                                                     improves, what it
                                                     costs and which
                                                     weaknesses remain?
                                                     Standard
                                                     documentation or a
                                                     list of limitations
                                                     alone is not enough.

  Presentation                                    10 The live demo and
                                                     Q&A. A polished pitch
                                                     cannot compensate for
                                                     a technically weak
                                                     system.

  **Total**                                  **100** 
  ------------------------------------------------------------------------

# 5 FORMATTING & LENGTH REQUIREMENTS

-   **Demonstration:** .webm or .mp4.
-   **Diagram:** .svg or .pdf, with editable source.
-   **Test results:** .json, .csv or .md.
-   **Documentation:** Markdown.
-   **Submission:** A single private GitHub repository, with the
    repository link submitted through the form.
-   All demonstrations and tests must use test accounts and synthetic
    private information, on an Ethereum test network or in a
    reproducible local environment. No real private keys, seed phrases
    or personal information may appear in any file.